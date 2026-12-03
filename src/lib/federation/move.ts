import { createHash, randomInt, timingSafeEqual } from 'node:crypto';
import { and, eq, isNotNull, isNull, or } from 'drizzle-orm';
import type { Db } from '@/db';
import { accountMoveChallenge, friendship, remoteActor, user } from '@/db/schema';
import { remotePairKey } from '@/lib/friends';
import { sendInBackground, sendMail, type Mailer } from '@/lib/mail';
import { moveCodeMail } from '@/lib/mail-templates';
import { federationEnabled, instanceDomain, publicOrigin } from './config';
import { defaultDeps as friendDeps, parseFriendInput, safeDeliver, type FedDeps } from './friends';
import { getHandle } from './handle';
import { privateHost } from './join-link';
import { isDomainBlocked } from './moderation';
import { upsertRemoteActor } from './remote-actors';
import { grantCoorganizer } from './coorganizer';

/**
 * Account merge, step 2 (#1968, epic #1887, docs/account-merge.md §2–§3.1): from the OLD account, name the main account and move.
 * Double proof: the main actor (fetched fresh) must list this account in `alsoKnownAs` (step 1 on its server) AND a fresh code
 * received by email must be entered here. Then `user.moved_to` is set (actor `movedTo`), every remote friendship actor gets a
 * `Move`, local friends are repointed to the main account, and writes are refused (`accountMoved`). Cancelling restores the
 * account; the 30-day cooldown runs from the move (a cancel does not reset it).
 */
export const MOVE_CODE_MINUTES = 10;
export const MOVE_COOLDOWN_DAYS = 30;
const MAX_ATTEMPTS = 3;
const RESEND_MS = 30_000;
const DAY = 86_400_000;

export type MoveResult<T = unknown> = ({ ok: true } & T) | { ok: false; error: string };
/** `fetchAliases`: `alsoKnownAs` URLs of an actor read **fresh** (no cache); null = unreachable / not an actor. */
export type MoveDeps = FedDeps & { fetchAliases: (actorUrl: string) => Promise<string[] | null>; mailer: Mailer; now?: () => Date };

/** Fresh read of an actor document (no cache) for its `alsoKnownAs`; accepts a string or an array. */
export async function fetchAliasesFresh(actorUrl: string): Promise<string[] | null> {
  try {
    const u = new URL(actorUrl);
    if (u.protocol !== 'https:' && process.env.FEDERATION_DEV_HTTP !== '1') return null;
    if (process.env.FEDERATION_DEV_HTTP !== '1' && privateHost(u.hostname)) return null;
    const res = await fetch(u, { headers: { accept: 'application/activity+json' }, redirect: 'error', signal: AbortSignal.timeout(8000), cache: 'no-store' });
    if (!res.ok) return null;
    const doc = (await res.json()) as { alsoKnownAs?: unknown };
    const a = doc.alsoKnownAs;
    return (Array.isArray(a) ? a : a ? [a] : []).filter((x): x is string => typeof x === 'string');
  } catch {
    return null;
  }
}

const hash = (userId: string, code: string) => createHash('sha256').update(`move:${userId}:${code}`).digest('hex');
export const myActorUrl = (handle: string) => `${publicOrigin()}/ap/users/${handle}`;

export function moveState(db: Db, userId: string, now = new Date()) {
  const u = db.select({ movedTo: user.movedTo, movedAt: user.movedAt }).from(user).where(eq(user.id, userId)).get();
  const c = db.select().from(accountMoveChallenge).where(eq(accountMoveChallenge.userId, userId)).get();
  const nextAt = u?.movedAt ? new Date(u.movedAt.getTime() + MOVE_COOLDOWN_DAYS * DAY) : null;
  return {
    movedTo: u?.movedTo ?? null,
    movedAt: u?.movedAt ?? null,
    pending: c && c.expiresAt > now ? { address: c.address } : null,
    cooldownUntil: nextAt && nextAt > now ? nextAt : null,
  };
}

/** Checks everything, stores the challenge and emails a fresh code. */
export async function startMove(db: Db, userId: string, input: unknown, deps: MoveDeps): Promise<MoveResult<{ address: string }>> {
  const now = (deps.now ?? (() => new Date()))();
  if (!federationEnabled()) return { ok: false, error: 'federationOff' };
  const addr = parseFriendInput(input);
  if (!addr) return { ok: false, error: 'invalidAddress' };
  const host = addr.domain.replace(/:\d+$/, '');
  if (addr.domain === instanceDomain().toLowerCase()) return { ok: false, error: 'aliasOwnServer' };
  if (process.env.FEDERATION_DEV_HTTP !== '1' && privateHost(host)) return { ok: false, error: 'invalidAddress' };
  if (isDomainBlocked(db, host) || isDomainBlocked(db, addr.domain)) return { ok: false, error: 'blocked' };

  const u = db.select({ email: user.email, locale: user.locale, handle: user.handle }).from(user).where(eq(user.id, userId)).get();
  if (!u) return { ok: false, error: 'unauthorized' };
  if (!u.handle) return { ok: false, error: 'federationOff' };
  const st = moveState(db, userId, now);
  if (st.movedTo) return { ok: false, error: 'alreadyMoved' };
  if (st.cooldownUntil) return { ok: false, error: 'moveCooldown' };
  const prev = db.select().from(accountMoveChallenge).where(eq(accountMoveChallenge.userId, userId)).get();
  if (prev && now.getTime() - prev.createdAt.getTime() < RESEND_MS) return { ok: false, error: 'tooManyRequests' };

  const target = await deps.resolve({ handle: addr.handle, domain: addr.domain });
  if (!target) return { ok: false, error: 'addressNotFound' };
  const aliases = await deps.fetchAliases(target.actorUrl);
  if (!aliases?.includes(myActorUrl(u.handle))) return { ok: false, error: 'moveNoAlias' };

  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  const values = {
    actorUrl: target.actorUrl, address: `${addr.handle}@${addr.domain}`, codeHash: hash(userId, code), attempts: 0,
    expiresAt: new Date(now.getTime() + MOVE_CODE_MINUTES * 60_000), createdAt: now,
  };
  db.insert(accountMoveChallenge).values({ userId, ...values }).onConflictDoUpdate({ target: accountMoveChallenge.userId, set: values }).run();
  sendInBackground(deps.mailer, moveCodeMail(u.email, { code, address: values.address, minutes: MOVE_CODE_MINUTES }, u.locale));
  return { ok: true, address: values.address };
}

/** Checks the code (3 attempts) and the alias again (fresh), then performs the move. */
export async function confirmMove(db: Db, userId: string, code: unknown, deps: MoveDeps): Promise<MoveResult<{ address: string }>> {
  const now = (deps.now ?? (() => new Date()))();
  const c = db.select().from(accountMoveChallenge).where(eq(accountMoveChallenge.userId, userId)).get();
  if (!c || c.expiresAt <= now || typeof code !== 'string' || !/^\d{6}$/.test(code.trim())) return { ok: false, error: 'aliasCodeInvalid' };
  if (!timingSafeEqual(Buffer.from(hash(userId, code.trim())), Buffer.from(c.codeHash))) {
    if (c.attempts + 1 >= MAX_ATTEMPTS) db.delete(accountMoveChallenge).where(eq(accountMoveChallenge.userId, userId)).run();
    else db.update(accountMoveChallenge).set({ attempts: c.attempts + 1 }).where(eq(accountMoveChallenge.userId, userId)).run();
    return { ok: false, error: 'aliasCodeInvalid' };
  }
  const st = moveState(db, userId, now);
  if (st.movedTo) return { ok: false, error: 'alreadyMoved' };
  if (st.cooldownUntil) return { ok: false, error: 'moveCooldown' };
  const handle = getHandle(db, userId).handle;
  if (!handle || !federationEnabled()) return { ok: false, error: 'federationOff' };
  // The alias may have been removed since the code was asked for: checked again, fresh.
  const aliases = await deps.fetchAliases(c.actorUrl);
  if (!aliases?.includes(myActorUrl(handle))) return { ok: false, error: 'moveNoAlias' };
  const host = new URL(c.actorUrl).host;
  if (isDomainBlocked(db, host)) return { ok: false, error: 'blocked' };

  db.update(user).set({ movedTo: c.actorUrl, movedAt: now, exportRead: null, cleanupKeptAt: null }).where(eq(user.id, userId)).run();
  db.delete(accountMoveChallenge).where(eq(accountMoveChallenge.userId, userId)).run();

  // Remote friendship actors (accepted and pending, either way) get the `Move`.
  const remotes = db.select({ id: friendship.remoteActorId }).from(friendship)
    .where(and(isNotNull(friendship.remoteActorId), eq(friendship.requesterId, userId))).all()
    .concat(db.select({ id: friendship.remoteActorId }).from(friendship).where(and(isNotNull(friendship.remoteActorId), eq(friendship.addresseeId, userId))).all());
  for (const id of new Set(remotes.map((r) => r.id!))) {
    const to = db.select().from(remoteActor).where(eq(remoteActor.id, id)).get();
    if (to && to.actorUrl !== c.actorUrl) await safeDeliver(deps, db, userId, id, { t: 'move', target: c.actorUrl });
  }
  await repointLocalFriends(db, userId, c, deps);
  // Upcoming outings stay here; the main account co-organises them from its own server (#1972).
  const addr = parseFriendInput(c.address);
  const found = addr ? await deps.resolve(addr).catch(() => null) : null;
  const main = upsertRemoteActor(db, {
    actorUrl: c.actorUrl, handle: found?.handle ?? addr?.handle ?? 'unknown', displayName: found?.displayName,
    inboxUrl: found?.inboxUrl ?? `${c.actorUrl}/inbox`, sharedInboxUrl: found?.sharedInboxUrl,
  });
  grantCoorganizer(db, userId, main.id, now);
  return { ok: true, address: c.address };
}

/**
 * Local friends of the old account are repointed by this server: each becomes a **remote** friend of the main account
 * (`friendship.remote_actor_id`, a `Follow` sent), without a duplicate if they already are friends with it. A cancel does not undo this.
 */
async function repointLocalFriends(db: Db, userId: string, target: { actorUrl: string; address: string }, deps: FedDeps) {
  const addr = parseFriendInput(target.address);
  const rows = db.select().from(friendship).where(and(eq(friendship.status, 'accepted'), isNull(friendship.remoteActorId), or(eq(friendship.requesterId, userId), eq(friendship.addresseeId, userId)))).all();
  if (rows.length === 0) return;
  const found = addr ? await deps.resolve(addr).catch(() => null) : null;
  const main = upsertRemoteActor(db, {
    actorUrl: target.actorUrl, handle: found?.handle ?? addr?.handle ?? 'unknown', displayName: found?.displayName,
    inboxUrl: found?.inboxUrl ?? `${target.actorUrl}/inbox`, sharedInboxUrl: found?.sharedInboxUrl,
  });
  for (const f of rows) {
    const friendId = f.requesterId === userId ? f.addresseeId : f.requesterId;
    if (!friendId) continue;
    db.delete(friendship).where(eq(friendship.id, f.id)).run();
    const exists = db.select().from(friendship).where(eq(friendship.pairKey, remotePairKey(friendId, main.id))).get();
    if (exists) continue;
    const id = crypto.randomUUID();
    db.insert(friendship).values({ id, requesterId: friendId, addresseeId: null, remoteActorId: main.id, pairKey: remotePairKey(friendId, main.id), status: 'accepted', respondedAt: new Date() }).run();
    await safeDeliver(deps, db, friendId, main.id, { t: 'follow', id });
  }
}

/** Cancel: the old account is normal again (the cooldown keeps running; friends already moved stay moved). */
export function cancelMove(db: Db, userId: string): MoveResult {
  const r = db.update(user).set({ movedTo: null }).where(and(eq(user.id, userId), isNotNull(user.movedTo))).run();
  return r.changes > 0 ? { ok: true } : { ok: false, error: 'notMoved' };
}

export const defaultMoveDeps = (): MoveDeps => ({ ...friendDeps, fetchAliases: fetchAliasesFresh, mailer: sendMail });
