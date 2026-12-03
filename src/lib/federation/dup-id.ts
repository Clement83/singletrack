import { scrypt, type ScryptOptions } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { PropertyValue } from '@fedify/vocab';
import type { Db } from '@/db';
import { accountDuplicate, remoteActor, remoteActorDupId, user } from '@/db/schema';
import { federationEnabled } from './config';
import { userIdByHandle } from './handle';
import { isDomainBlocked } from './moderation';
import { serverAnnounces } from './nodeinfo';
import { notifyDuplicate } from './duplicate-notify';

/**
 * Duplicate-account detection (#1966, epic #1887, docs/account-merge.md §3): every account has an id computed from its normalised
 * email, identical on every singletrack server, shared **instead of** the email, only with servers announcing
 * `singletrack:dup-id` in NodeInfo. A match is a proposal, never proof.
 */
export const DUP_ID_FEATURE = 'singletrack:dup-id';
/** Name of the `PropertyValue` attached to activities. */
export const DUP_ID_PROPERTY = 'singletrack:dup-id';
/** Fixed salt and scrypt parameters: part of the protocol (changing them breaks matching between servers; bump the `v1`). */
const SALT = 'singletrack:dup-id:v1';
const PARAMS: ScryptOptions = { N: 1 << 15, r: 8, p: 1, maxmem: 128 * 1024 * 1024 };
export const DUP_ID_RE = /^[0-9a-f]{64}$/;

/** Lower case, all whitespace removed. */
export const normalizeEmail = (email: string) => email.toLowerCase().replace(/\s+/g, '');

const scryptAsync = (pw: string) => new Promise<string>((res, rej) => scrypt(pw, SALT, 32, PARAMS, (e, k) => (e ? rej(e) : res(k.toString('hex')))));

export const computeDupId = (email: string) => scryptAsync(normalizeEmail(email));

/** Computes the id if missing or if the email changed (stored marker avoids the hash on every update), then looks for matches. */
export async function ensureDupId(db: Db, userId: string): Promise<string | null> {
  const u = db.select({ email: user.email, dupId: user.dupId, dupIdEmail: user.dupIdEmail }).from(user).where(eq(user.id, userId)).get();
  if (!u) return null;
  const norm = normalizeEmail(u.email);
  if (u.dupId && u.dupIdEmail === norm) return u.dupId;
  const id = await scryptAsync(norm);
  db.update(user).set({ dupId: id, dupIdEmail: norm }).where(eq(user.id, userId)).run();
  matchLocalUser(db, userId, id);
  return id;
}

/** Catch-up for existing accounts (start-up, in the background). */
export async function backfillDupIds(db: Db): Promise<number> {
  const rows = db.select({ id: user.id, email: user.email, dupIdEmail: user.dupIdEmail, dupId: user.dupId }).from(user).all();
  let n = 0;
  for (const r of rows) {
    if (r.dupId && r.dupIdEmail === normalizeEmail(r.email)) continue;
    try { await ensureDupId(db, r.id); n++; } catch (e) { console.warn('[federation] dup-id', e instanceof Error ? e.message : e); }
  }
  return n;
}

const addMatch = (db: Db, userId: string, actor: { id: string; domain: string }) => {
  const n = db.insert(accountDuplicate).values({ userId, remoteActorId: actor.id, domain: actor.domain }).onConflictDoNothing().run().changes;
  if (n > 0) notifyDuplicate(db, userId);
  return n;
};

/** A local account just got its id: compares it with the ids already received. */
export function matchLocalUser(db: Db, userId: string, dupId: string): number {
  return db.select({ id: remoteActor.id, domain: remoteActor.domain }).from(remoteActorDupId).innerJoin(remoteActor, eq(remoteActor.id, remoteActorDupId.remoteActorId)).where(eq(remoteActorDupId.dupId, dupId)).all()
    .reduce((n, a) => n + addMatch(db, userId, a), 0);
}

/** Id received with an activity from `actorUrl`: stored, then compared with local accounts. Invalid format or blocked server ⇒ ignored. */
export function onRemoteDupId(db: Db, actorUrl: string, dupId: string): number {
  if (!DUP_ID_RE.test(dupId)) return 0;
  const actor = db.select().from(remoteActor).where(eq(remoteActor.actorUrl, actorUrl)).get();
  if (!actor || isDomainBlocked(db, actor.domain)) return 0;
  db.insert(remoteActorDupId).values({ remoteActorId: actor.id, dupId }).onConflictDoUpdate({ target: remoteActorDupId.remoteActorId, set: { dupId } }).run();
  return db.select({ id: user.id }).from(user).where(eq(user.dupId, dupId)).all().reduce((n, u) => n + addMatch(db, u.id, actor), 0);
}

/** Reads the id among an activity's attachments. */
export async function readDupId(attachments: AsyncIterable<unknown>): Promise<string | null> {
  for await (const a of attachments) {
    if (a instanceof PropertyValue && a.name?.toString() === DUP_ID_PROPERTY) return a.value?.toString() ?? null;
  }
  return null;
}

/** Attachment carrying my id: only if the recipient's server announces the feature (never Mastodon & co). */
export async function dupIdAttachments(db: Db, userId: string, recipientActorUrl: string, announces = serverAnnounces): Promise<PropertyValue[]> {
  if (!federationEnabled()) return [];
  const u = db.select({ dupId: user.dupId }).from(user).where(eq(user.id, userId)).get();
  if (!u?.dupId) return [];
  let origin: string;
  try { origin = new URL(recipientActorUrl).origin; } catch { return []; }
  return (await announces(origin, DUP_ID_FEATURE).catch(() => false)) ? [new PropertyValue({ name: DUP_ID_PROPERTY, value: u.dupId })] : [];
}

/** Same, from the sender's handle (delivery functions only know the handle). */
export async function dupIdAttachmentsForHandle(handle: string, recipientActorUrl: string): Promise<PropertyValue[]> {
  try {
    const { getDb } = await import('@/db');
    const { db } = getDb();
    const id = userIdByHandle(db, handle);
    return id ? await dupIdAttachments(db, id, recipientActorUrl) : [];
  } catch (e) {
    // The id is optional: a failure never blocks the delivery.
    console.warn('[federation] dup-id attachment', e instanceof Error ? e.message : e);
    return [];
  }
}

export const listDuplicates = (db: Db, userId: string) =>
  db.select().from(accountDuplicate).where(eq(accountDuplicate.userId, userId)).all();
