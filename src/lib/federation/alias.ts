import { createHash, randomInt, timingSafeEqual } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import type { Db } from '@/db';
import { accountAlias, accountAliasChallenge, user } from '@/db/schema';
import { sendInBackground, sendMail, type Mailer } from '@/lib/mail';
import { aliasCodeMail } from '@/lib/mail-templates';
import { federationEnabled, instanceDomain } from './config';
import { parseFriendInput, resolveWithFedify, type ResolveActor } from './friends';
import { privateHost } from './join-link';
import { isDomainBlocked } from './moderation';

/**
 * Account merge, step 1 (#1965, epic #1887, docs/account-merge.md §2): the main account declares "my old account is
 * `pseudo@other-server`" (`alsoKnownAs` in the actor). Adding needs a **fresh code received by email** (passwordless: it replaces
 * Mastodon's password prompt); removing needs nothing more than the session. An alias proves nothing alone: the `Move` (P3) checks
 * the other direction on the old server.
 */
export const ALIAS_CODE_MINUTES = 10;
export const ALIAS_MAX = 5;
const MAX_ATTEMPTS = 3;
const RESEND_MS = 30_000;

export type AliasResult<T = unknown> = ({ ok: true } & T) | { ok: false; error: string };
export type AliasDeps = { resolve: ResolveActor; mailer: Mailer; now?: () => Date };
const defaultDeps: AliasDeps = { resolve: (a) => resolveWithFedify(a), mailer: (...a) => sendMail(...a) };

const hash = (userId: string, code: string) => createHash('sha256').update(`${userId}:${code}`).digest('hex');
const devHttp = () => process.env.FEDERATION_DEV_HTTP === '1';

export const listAliases = (db: Db, userId: string) =>
  db.select({ id: accountAlias.id, address: accountAlias.address, actorUrl: accountAlias.actorUrl }).from(accountAlias).where(eq(accountAlias.userId, userId)).orderBy(accountAlias.createdAt).all();

/** Actor URLs published as `alsoKnownAs`. */
export const aliasUrls = (db: Db, userId: string) => listAliases(db, userId).map((a) => a.actorUrl);

export const pendingAlias = (db: Db, userId: string, now = new Date()) => {
  const c = db.select().from(accountAliasChallenge).where(eq(accountAliasChallenge.userId, userId)).get();
  return c && c.expiresAt > now ? { address: c.address } : null;
};

/** Checks the address, resolves the actor, stores the challenge and emails a fresh code. */
export async function startAlias(db: Db, userId: string, input: unknown, deps: AliasDeps = defaultDeps): Promise<AliasResult<{ address: string }>> {
  const now = (deps.now ?? (() => new Date()))();
  if (!federationEnabled()) return { ok: false, error: 'federationOff' };
  const addr = parseFriendInput(input);
  if (!addr) return { ok: false, error: 'invalidAddress' };
  const host = addr.domain.replace(/:\d+$/, '');
  if (addr.domain === instanceDomain().toLowerCase()) return { ok: false, error: 'aliasOwnServer' };
  if (!devHttp() && privateHost(host)) return { ok: false, error: 'invalidAddress' };
  if (isDomainBlocked(db, host) || isDomainBlocked(db, addr.domain)) return { ok: false, error: 'blocked' };

  const u = db.select({ email: user.email, locale: user.locale }).from(user).where(eq(user.id, userId)).get();
  if (!u) return { ok: false, error: 'unauthorized' };
  if (listAliases(db, userId).length >= ALIAS_MAX) return { ok: false, error: 'aliasLimit' };
  const prev = db.select().from(accountAliasChallenge).where(eq(accountAliasChallenge.userId, userId)).get();
  if (prev && now.getTime() - prev.createdAt.getTime() < RESEND_MS) return { ok: false, error: 'tooManyRequests' };

  const actor = await deps.resolve({ handle: addr.handle, domain: addr.domain });
  if (!actor) return { ok: false, error: 'addressNotFound' };
  let actorHost: string;
  try { actorHost = new URL(actor.actorUrl).host; } catch { return { ok: false, error: 'addressNotFound' }; }
  if (isDomainBlocked(db, actorHost)) return { ok: false, error: 'blocked' };
  if (db.select().from(accountAlias).where(and(eq(accountAlias.userId, userId), eq(accountAlias.actorUrl, actor.actorUrl))).get()) return { ok: false, error: 'aliasExists' };

  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  const values = {
    actorUrl: actor.actorUrl, address: `${addr.handle}@${addr.domain}`, codeHash: hash(userId, code), attempts: 0,
    expiresAt: new Date(now.getTime() + ALIAS_CODE_MINUTES * 60_000), createdAt: now,
  };
  db.insert(accountAliasChallenge).values({ userId, ...values }).onConflictDoUpdate({ target: accountAliasChallenge.userId, set: values }).run();
  sendInBackground(deps.mailer, aliasCodeMail(u.email, { code, address: values.address, minutes: ALIAS_CODE_MINUTES }, u.locale));
  return { ok: true, address: values.address };
}

/** Checks the emailed code (3 attempts) and, if right, records the alias. */
export function confirmAlias(db: Db, userId: string, code: unknown, now = new Date()): AliasResult<{ address: string }> {
  const c = db.select().from(accountAliasChallenge).where(eq(accountAliasChallenge.userId, userId)).get();
  if (!c || c.expiresAt <= now || typeof code !== 'string' || !/^\d{6}$/.test(code.trim())) return { ok: false, error: 'aliasCodeInvalid' };
  const given = Buffer.from(hash(userId, code.trim()));
  const real = Buffer.from(c.codeHash);
  if (!timingSafeEqual(given, real)) {
    if (c.attempts + 1 >= MAX_ATTEMPTS) db.delete(accountAliasChallenge).where(eq(accountAliasChallenge.userId, userId)).run();
    else db.update(accountAliasChallenge).set({ attempts: c.attempts + 1 }).where(eq(accountAliasChallenge.userId, userId)).run();
    return { ok: false, error: 'aliasCodeInvalid' };
  }
  db.insert(accountAlias).values({ userId, actorUrl: c.actorUrl, address: c.address }).onConflictDoNothing().run();
  db.delete(accountAliasChallenge).where(eq(accountAliasChallenge.userId, userId)).run();
  return { ok: true, address: c.address };
}

export function removeAlias(db: Db, userId: string, id: string): boolean {
  return db.delete(accountAlias).where(and(eq(accountAlias.userId, userId), eq(accountAlias.id, id))).run().changes > 0;
}
