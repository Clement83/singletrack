import { createHash, randomInt, timingSafeEqual } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { and, eq, type AnyColumn, inArray, isNull, ne, or } from 'drizzle-orm';
import type { Db } from '@/db';
import {
  accountDeleteChallenge, contact, deletedAccount, friendship, handleHistory, invitation, outing, outingComment, outingPhoto, outingRide,
  outingVideo, remoteOuting, remoteResponse, track, user, verification,
} from '@/db/schema';
import { federationEnabled } from '@/lib/federation/config';
import { defaultDeps as friendDeps, safeDeliver, type FedDeps } from '@/lib/federation/friends';
import { sendInBackground, sendMail, type Mailer } from '@/lib/mail';
import { deleteCodeMail } from '@/lib/mail-templates';
import { cancelOuting } from '@/lib/outings/leave';
import { mediaDir } from '@/lib/outings/photos';
import { videoFile } from '@/lib/outings/videos';

/**
 * Deleting one's own account (#1967, epic #1887; docs/account-merge.md §5). Irreversible, confirmed by a fresh code emailed
 * to the account. What goes: tracks that are not public, ridden tracks, photos, videos, messages, friends, sessions, paired
 * app devices, keys. Upcoming outings are cancelled first (participants emailed, `Update(Event)` sent). A past outing is
 * **anonymised** (no organiser) so the other participants keep their history, unless nobody else took part: then it is erased
 * with its media. Federation: `Delete(actor)` to every known remote account, then the actor answers 410 (`deleted_account`).
 * A moved account (#1968) may be deleted too: the tombstone replaces the `movedTo` redirect.
 */
export const DELETE_CODE_MINUTES = 10;
const MAX_ATTEMPTS = 3;
const RESEND_MS = 30_000;

export type DeleteResult<T = unknown> = ({ ok: true } & T) | { ok: false; error: string };
export type DeleteDeps = { fed: FedDeps; mailer: Mailer; now?: () => Date; dir?: string; publish?: (db: Db, outingId: string) => Promise<void> };

const hash = (userId: string, code: string) => createHash('sha256').update(`delete:${userId}:${code}`).digest('hex');

/** Emails a fresh code (rate-limited, 10 min, 3 attempts). */
export function startDelete(db: Db, userId: string, deps: Pick<DeleteDeps, 'mailer' | 'now'>): DeleteResult {
  const now = (deps.now ?? (() => new Date()))();
  const u = db.select({ email: user.email, locale: user.locale }).from(user).where(eq(user.id, userId)).get();
  if (!u) return { ok: false, error: 'unauthorized' };
  const prev = db.select().from(accountDeleteChallenge).where(eq(accountDeleteChallenge.userId, userId)).get();
  if (prev && now.getTime() - prev.createdAt.getTime() < RESEND_MS) return { ok: false, error: 'tooManyRequests' };
  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  const values = { codeHash: hash(userId, code), attempts: 0, expiresAt: new Date(now.getTime() + DELETE_CODE_MINUTES * 60_000), createdAt: now };
  db.insert(accountDeleteChallenge).values({ userId, ...values }).onConflictDoUpdate({ target: accountDeleteChallenge.userId, set: values }).run();
  sendInBackground(deps.mailer, deleteCodeMail(u.email, { code, minutes: DELETE_CODE_MINUTES }, u.locale));
  return { ok: true };
}

/** Checks the code, then deletes everything. */
export async function confirmDelete(db: Db, userId: string, code: unknown, deps: DeleteDeps): Promise<DeleteResult> {
  const now = (deps.now ?? (() => new Date()))();
  const c = db.select().from(accountDeleteChallenge).where(eq(accountDeleteChallenge.userId, userId)).get();
  if (!c || c.expiresAt <= now || typeof code !== 'string' || !/^\d{6}$/.test(code.trim())) return { ok: false, error: 'aliasCodeInvalid' };
  if (!timingSafeEqual(Buffer.from(hash(userId, code.trim())), Buffer.from(c.codeHash))) {
    if (c.attempts + 1 >= MAX_ATTEMPTS) db.delete(accountDeleteChallenge).where(eq(accountDeleteChallenge.userId, userId)).run();
    else db.update(accountDeleteChallenge).set({ attempts: c.attempts + 1 }).where(eq(accountDeleteChallenge.userId, userId)).run();
    return { ok: false, error: 'aliasCodeInvalid' };
  }
  await deleteAccount(db, userId, deps);
  return { ok: true };
}

/** Remote accounts that know this one: friends (requests included), organisers of outings joined, guests of my outings. */
function knownRemoteActors(db: Db, userId: string, mine: string[]): string[] {
  const ids = new Set<string>();
  for (const f of db.select({ r: friendship.remoteActorId }).from(friendship).where(or(eq(friendship.requesterId, userId), eq(friendship.addresseeId, userId))).all()) if (f.r) ids.add(f.r);
  for (const r of db.select({ r: remoteOuting.remoteActorId }).from(remoteResponse).innerJoin(remoteOuting, eq(remoteOuting.id, remoteResponse.remoteOutingId))
    .where(eq(remoteResponse.userId, userId)).all()) ids.add(r.r);
  if (mine.length) for (const i of db.select({ r: invitation.remoteActorId }).from(invitation).where(inArray(invitation.outingId, mine)).all()) if (i.r) ids.add(i.r);
  return [...ids];
}

/** Irreversible. No code check here: callers go through `confirmDelete`. */
export async function deleteAccount(db: Db, userId: string, deps: DeleteDeps): Promise<void> {
  const now = (deps.now ?? (() => new Date()))();
  const dir = deps.dir ?? mediaDir();
  const u = db.select({ email: user.email, handle: user.handle }).from(user).where(eq(user.id, userId)).get();
  if (!u) return;

  // 1. Upcoming outings I organise: cancelled, participants emailed, the new status sent to the servers concerned.
  const owned = db.select().from(outing).where(or(eq(outing.ownerId, userId), and(isNull(outing.ownerId), eq(outing.createdBy, userId)))).all();
  for (const o of owned) {
    if (o.status !== 'planned' || o.startsAt.getTime() <= now.getTime() || o.ownerId !== userId) continue;
    cancelOuting(db, userId, o.slug, deps.mailer);
    if (federationEnabled() && deps.publish) await deps.publish(db, o.id).catch((e) => console.warn('[account-delete] publish', e instanceof Error ? e.message : e));
  }

  // 2. Federation: `Delete(actor)` to every known server (keys are read now, the queue keeps the signed activity).
  if (federationEnabled() && u.handle) {
    for (const id of knownRemoteActors(db, userId, owned.map((o) => o.id))) await safeDeliver(deps.fed, db, userId, id, { t: 'delete' });
  }

  // 3. What is mine to erase. Outings with nobody else are erased whole; the others are anonymised by the `set null` of the FKs.
  const myInvitations = db.select({ id: invitation.id }).from(invitation).where(eq(invitation.userId, userId)).all().map((i) => i.id);
  const alone = owned.filter((o) => o.ownerId === userId && o.visibility !== 'public' && !db.select({ id: invitation.id }).from(invitation)
    .where(and(eq(invitation.outingId, o.id), isNull(invitation.revokedAt), or(isNull(invitation.userId), ne(invitation.userId, userId)))).get());
  const aloneIds = new Set(alone.map((o) => o.id));
  const mineSql = (author: AnyColumn, inv: AnyColumn) =>
    myInvitations.length ? or(eq(author, userId), inArray(inv, myInvitations)) : eq(author, userId);
  const photos = db.select({ id: outingPhoto.id, outingId: outingPhoto.outingId }).from(outingPhoto).where(mineSql(outingPhoto.authorUserId, outingPhoto.invitationId)).all();
  const videos = db.select({ id: outingVideo.id, outingId: outingVideo.outingId }).from(outingVideo).where(mineSql(outingVideo.authorUserId, outingVideo.invitationId)).all();
  const files = [
    ...photos.flatMap((p) => [join(dir, p.outingId, `${p.id}.jpg`), join(dir, p.outingId, `${p.id}.thumb.jpg`)]),
    ...videos.flatMap((v) => (['src', 'mp4', 'thumb'] as const).map((k) => videoFile(dir, v.outingId, v.id, k))),
  ];
  const handles = [u.handle, ...db.select({ h: handleHistory.handle }).from(handleHistory).where(eq(handleHistory.userId, userId)).all().map((h) => h.h)].filter((h): h is string => !!h);

  db.transaction((tx) => {
    tx.delete(outingPhoto).where(mineSql(outingPhoto.authorUserId, outingPhoto.invitationId)).run();
    tx.delete(outingVideo).where(mineSql(outingVideo.authorUserId, outingVideo.invitationId)).run();
    tx.delete(outingRide).where(mineSql(outingRide.authorUserId, outingRide.invitationId)).run();
    tx.delete(outingComment).where(mineSql(outingComment.authorUserId, outingComment.invitationId)).run();
    if (aloneIds.size) tx.delete(outing).where(inArray(outing.id, [...aloneIds])).run();
    tx.delete(invitation).where(eq(invitation.userId, userId)).run();
    // The migrated database keeps NO ACTION on these foreign keys (the schema says `set null`): cleared by hand.
    tx.update(invitation).set({ createdByUserId: null }).where(eq(invitation.createdByUserId, userId)).run();
    tx.update(outing).set({ ownerId: null }).where(eq(outing.ownerId, userId)).run();
    tx.update(outing).set({ createdBy: null }).where(eq(outing.createdBy, userId)).run();
    tx.update(contact).set({ userId: null }).where(eq(contact.userId, userId)).run();
    // Tracks that are not public (or drafts) go; public ones stay, anonymised (`created_by` set null).
    tx.delete(track).where(and(eq(track.createdBy, userId), or(ne(track.visibility, 'public'), eq(track.status, 'draft')))).run();
    for (const h of handles) tx.insert(deletedAccount).values({ handle: h, deletedAt: now }).onConflictDoNothing().run();
    tx.delete(verification).where(eq(verification.identifier, u.email)).run();
    tx.delete(user).where(eq(user.id, userId)).run(); // cascade: sessions, accounts, friends, keys, app devices, preferences…
  });

  for (const f of files) rmSync(f, { force: true });
  for (const id of aloneIds) rmSync(join(dir, id), { recursive: true, force: true });
}

export const defaultDeleteDeps = (): DeleteDeps => ({
  fed: friendDeps,
  mailer: sendMail,
  publish: async (db, id) => (await import('@/lib/federation/outings')).publishOuting(db, id, 'Update'),
});
