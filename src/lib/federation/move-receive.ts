import { and, eq } from 'drizzle-orm';
import type { Db } from '@/db';
import { contact, friendship, remoteActor, remoteActorBlock, user } from '@/db/schema';
import { pairKey, remotePairKey } from '@/lib/friends';
import { rateLimit } from '@/lib/outings/rate-limit';
import { federationEnabled, publicOrigin } from './config';
import { defaultDeps, safeDeliver, type FedDeps } from './friends';
import { privateHost } from './join-link';
import { isDomainBlocked, logRefusal } from './moderation';
import { getRemoteActor, upsertRemoteActor } from './remote-actors';

/**
 * Receiving a `Move` (#1970, epic #1887, docs/account-merge.md §3.2). A remote account that moved: the friends it had here are
 * repointed to the new account, **without duplicate**. Same checks as Mastodon, stricter on one point (SWICG): both documents are
 * fetched fresh and must agree (`alsoKnownAs` on the target, `movedTo` on the old actor), otherwise ignored and logged.
 */
export const MOVE_COOLDOWN_MS = 30 * 86_400_000;
/** Accepted `Move` per origin server and per day: a server moving thousands of fake accounts gets throttled. */
export const MOVE_PER_SERVER_PER_DAY = 10;

export type FreshActor = { id: string; handle: string; displayName: string | null; inboxUrl: string; sharedInboxUrl: string | null; aliases: string[]; movedTo: string | null };
export type MoveReceiveDeps = FedDeps & { fetchActor: (url: string) => Promise<FreshActor | null>; now?: () => Date };

const asList = (v: unknown): string[] => (Array.isArray(v) ? v : v ? [v] : []).map((x) => (typeof x === 'string' ? x : (x as { id?: unknown } | null)?.id)).filter((x): x is string => typeof x === 'string');

/** Fresh read of an actor document (no cache, no redirect, 8 s). */
export async function fetchActorFresh(actorUrl: string): Promise<FreshActor | null> {
  try {
    const u = new URL(actorUrl);
    const dev = process.env.FEDERATION_DEV_HTTP === '1';
    if (u.protocol !== 'https:' && !dev) return null;
    if (!dev && privateHost(u.hostname)) return null;
    const res = await fetch(u, { headers: { accept: 'application/activity+json' }, redirect: 'error', signal: AbortSignal.timeout(8000), cache: 'no-store' });
    if (!res.ok) return null;
    const d = (await res.json()) as Record<string, unknown>;
    const ep = d.endpoints as { sharedInbox?: unknown } | undefined;
    if (typeof d.id !== 'string' || typeof d.inbox !== 'string') return null;
    return {
      id: d.id,
      handle: typeof d.preferredUsername === 'string' ? d.preferredUsername : u.pathname.split('/').pop() ?? '',
      displayName: typeof d.name === 'string' ? d.name : null,
      inboxUrl: d.inbox,
      sharedInboxUrl: typeof ep?.sharedInbox === 'string' ? ep.sharedInbox : null,
      aliases: asList(d.alsoKnownAs),
      movedTo: asList(d.movedTo)[0] ?? null,
    };
  } catch {
    return null;
  }
}

export const defaultMoveReceiveDeps = (): MoveReceiveDeps => ({ ...defaultDeps, fetchActor: fetchActorFresh });

export type MoveOutcome = { ok: true; moved: number; merged: number } | { ok: false; reason: string };

/** Local account behind an actor path `/ap/users/<handle>`, if any. */
function localUserOfActor(db: Db, pathname: string): { id: string } | null {
  const m = /^\/ap\/users\/([^/]+)\/?$/.exec(pathname);
  if (!m) return null;
  return db.select({ id: user.id }).from(user).where(eq(user.handle, decodeURIComponent(m[1]))).get() ?? null;
}

/** The old remote actor's friendships here are turned into local friendships with `mainId` (merged if one already exists). */
async function moveToLocal(db: Db, old: typeof remoteActor.$inferSelect, targetHref: string, mainId: string, deps: MoveReceiveDeps, now: Date): Promise<MoveOutcome> {
  db.update(remoteActor).set({ movedTo: targetHref, movedAt: now }).where(eq(remoteActor.id, old.id)).run();
  let moved = 0, merged = 0;
  for (const f of db.select().from(friendship).where(eq(friendship.remoteActorId, old.id)).all()) {
    const userId = f.requesterId ?? f.addresseeId;
    if (!userId) continue;
    const sentFollow = f.requesterId === userId || f.status === 'accepted';
    const oldFollowId = f.requesterId === userId ? f.id : `${f.id}-back`;
    const key = pairKey(userId, mainId);
    const existing = userId !== mainId ? db.select().from(friendship).where(eq(friendship.pairKey, key)).get() : null;
    if (userId === mainId || existing) {
      db.delete(friendship).where(eq(friendship.id, f.id)).run();
      merged++;
    } else {
      const theyAsked = f.requesterId === null;
      db.update(friendship).set({
        requesterId: theyAsked ? mainId : userId, addresseeId: theyAsked ? userId : mainId,
        remoteActorId: null, remoteFollowId: null, pairKey: key,
      }).where(eq(friendship.id, f.id)).run();
      moved++;
    }
    db.update(contact).set({ remoteActorId: null }).where(and(eq(contact.ownerUserId, userId), eq(contact.remoteActorId, old.id))).run();
    if (sentFollow) await safeDeliver(deps, db, userId, old.id, { t: 'undo', followId: oldFollowId });
  }
  return { ok: true, moved, merged };
}

/** `Move` from `actorUrl` (signature verified by Fedify; `actor` = `object`, checked by the caller) towards `targetUrl`. */
export async function onMove(db: Db, actorUrl: string, targetUrl: string | null, deps: MoveReceiveDeps = defaultMoveReceiveDeps()): Promise<MoveOutcome> {
  const now = (deps.now ?? (() => new Date()))();
  const refuse = (reason: string, domain?: string | null): MoveOutcome => { logRefusal(db, { domain, reason: 'move_invalid', activity: `Move:${reason}` }, now); return { ok: false, reason }; };
  const old = getRemoteActor(db, actorUrl);
  if (!federationEnabled() || !old) return { ok: false, reason: 'unknown' };
  let target: URL;
  try { target = new URL(targetUrl ?? ''); } catch { return refuse('target', old.domain); }
  if (target.protocol !== 'https:' && process.env.FEDERATION_DEV_HTTP !== '1') return refuse('target', old.domain);
  if (target.href === old.actorUrl) return refuse('target', old.domain);
  if (isDomainBlocked(db, target.host)) return refuse('blocked', old.domain);

  // A repeated Move (same target) is ignored; another one within the cooldown too.
  if (old.movedAt && now.getTime() - old.movedAt.getTime() < MOVE_COOLDOWN_MS) return { ok: false, reason: old.movedTo === target.href ? 'repeat' : 'cooldown' };
  if (!rateLimit(`move:${old.domain}`, MOVE_PER_SERVER_PER_DAY, 86_400_000, now.getTime())) { logRefusal(db, { domain: old.domain, reason: 'rate_limit', activity: 'Move' }, now); return { ok: false, reason: 'rate_limit' }; }

  // Double proof, fresh on both sides.
  const [newDoc, oldDoc] = await Promise.all([deps.fetchActor(target.href), deps.fetchActor(old.actorUrl)]);
  if (!newDoc || newDoc.id !== target.href || !newDoc.aliases.includes(old.actorUrl)) return refuse('no-alias', old.domain);
  if (!oldDoc || oldDoc.movedTo !== target.href) return refuse('no-moved-to', old.domain);

  // Target on this very server (#2019): the friend becomes a local friend, nothing goes over federation but the Undo to the old account.
  const localMain = target.origin === new URL(publicOrigin()).origin ? localUserOfActor(db, target.pathname) : null;
  if (localMain) return moveToLocal(db, old, target.href, localMain.id, deps, now);

  const main = upsertRemoteActor(db, { actorUrl: target.href, handle: newDoc.handle, displayName: newDoc.displayName, inboxUrl: newDoc.inboxUrl, sharedInboxUrl: newDoc.sharedInboxUrl }, now);
  db.update(remoteActor).set({ movedTo: target.href, movedAt: now }).where(eq(remoteActor.id, old.id)).run();

  let moved = 0, merged = 0;
  for (const f of db.select().from(friendship).where(eq(friendship.remoteActorId, old.id)).all()) {
    const userId = f.requesterId ?? f.addresseeId;
    if (!userId) continue;
    if (db.select().from(remoteActorBlock).where(and(eq(remoteActorBlock.userId, userId), eq(remoteActorBlock.remoteActorId, main.id))).get()) continue; // blocked target: nothing moves
    // I sent a Follow to the old account if I asked, or if I accepted (Follow back).
    const sentFollow = f.requesterId === userId || f.status === 'accepted';
    const oldFollowId = f.requesterId === userId ? f.id : `${f.id}-back`;
    const existing = db.select().from(friendship).where(eq(friendship.pairKey, remotePairKey(userId, main.id))).get();
    if (existing) {
      db.delete(friendship).where(eq(friendship.id, f.id)).run(); // already related to the new account: merge, no duplicate
      merged++;
    } else {
      db.update(friendship).set({ remoteActorId: main.id, pairKey: remotePairKey(userId, main.id), remoteFollowId: null }).where(eq(friendship.id, f.id)).run();
      moved++;
    }
    const mine = db.select({ id: contact.id }).from(contact).where(and(eq(contact.ownerUserId, userId), eq(contact.remoteActorId, old.id))).all();
    if (mine.length && !db.select({ id: contact.id }).from(contact).where(and(eq(contact.ownerUserId, userId), eq(contact.remoteActorId, main.id))).get()) {
      db.update(contact).set({ remoteActorId: main.id }).where(and(eq(contact.ownerUserId, userId), eq(contact.remoteActorId, old.id))).run();
    } else if (mine.length) {
      db.update(contact).set({ remoteActorId: null }).where(and(eq(contact.ownerUserId, userId), eq(contact.remoteActorId, old.id))).run();
    }
    if (sentFollow) {
      await safeDeliver(deps, db, userId, old.id, { t: 'undo', followId: oldFollowId });
      if (!existing) await safeDeliver(deps, db, userId, main.id, { t: 'follow', id: oldFollowId });
    }
  }
  return { ok: true, moved, merged };
}
