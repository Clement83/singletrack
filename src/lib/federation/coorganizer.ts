import { and, eq, gt } from 'drizzle-orm';
import type { Db } from '@/db';
import { invitation, outing, outingCoorganizer, OUTING_EBIKE, OUTING_LEVELS, type OutingRow } from '@/db/schema';
import { newInviteToken } from '@/lib/outings/tokens';
import { emitOutingChange, emitRemoteInvites } from '@/lib/outings/federation-hook';
import { federationEnabled } from './config';
import { isDomainBlocked, logRefusal } from './moderation';
import { getRemoteActor } from './remote-actors';
import { localOutingId, type EventData } from './outings';

/**
 * Remote co-organiser (#1972, epic #1887, docs/account-merge.md §6). After an account move, the main account (on another
 * server) manages the old account's upcoming outings through signed activities received here:
 * `Update(Event)` (edit), `Delete` (cancel), `Invite` (a remote friend). The signer must be a co-organiser of that very outing;
 * anyone else is refused. The change is applied as if the organiser made it, then the usual `Update(Event)` goes to everyone,
 * still attributed to the organiser's actor. Never the track, never making an outing public.
 */
export type CoorgResult = { ok: true } | { ok: false; reason: 'federation' | 'not_found' | 'forbidden' | 'closed' | 'invalid' };

const GRACE_MS = 6 * 3600_000;

/** Gives `actorId` the co-organisation of every upcoming, planned outing owned by `userId`. Returns the count. */
export function grantCoorganizer(db: Db, userId: string, actorId: string, now = new Date()): number {
  const rows = db.select({ id: outing.id }).from(outing)
    .where(and(eq(outing.ownerId, userId), eq(outing.status, 'planned'), gt(outing.startsAt, new Date(now.getTime() - GRACE_MS)))).all();
  for (const r of rows) db.insert(outingCoorganizer).values({ outingId: r.id, remoteActorId: actorId, createdAt: now }).onConflictDoNothing().run();
  return rows.length;
}

export const isCoorganizer = (db: Db, outingId: string, actorId: string) =>
  !!db.select({ id: outingCoorganizer.id }).from(outingCoorganizer).where(and(eq(outingCoorganizer.outingId, outingId), eq(outingCoorganizer.remoteActorId, actorId))).get();

/** The local outing designated by `objectUrl`, if `actorUrl` (signature verified by Fedify) co-organises it and it is still open. */
function authorize(db: Db, actorUrl: string, objectUrl: string | null, now: Date): { o: OutingRow } | { fail: CoorgResult } {
  const fail = (reason: Exclude<CoorgResult, { ok: true }>['reason']): { fail: CoorgResult } => ({ fail: { ok: false, reason } });
  if (!federationEnabled()) return fail('federation');
  const id = localOutingId(objectUrl);
  const o = id ? db.select().from(outing).where(eq(outing.id, id)).get() : undefined;
  const actor = getRemoteActor(db, actorUrl);
  if (!o || !actor) return fail('not_found');
  if (isDomainBlocked(db, actor.domain)) return fail('forbidden');
  if (!isCoorganizer(db, o.id, actor.id)) { logRefusal(db, { domain: actor.domain, reason: 'invalid', activity: 'Coorganizer' }, now); return fail('forbidden'); }
  if (o.status !== 'planned' || o.startsAt.getTime() + GRACE_MS < now.getTime()) return fail('closed');
  return { o };
}

/** `Update(Event)` of a local outing signed by a co-organiser. Editable: title, description, date, meeting point, level, e-bike, seats, visibility (never to public); `status: cancelled` cancels. */
export function onCoorganizerUpdate(db: Db, actorUrl: string, data: EventData, now = new Date()): CoorgResult {
  if (data.actorUrl !== actorUrl) return { ok: false, reason: 'forbidden' };
  const a = authorize(db, actorUrl, data.objectUrl, now);
  if ('fail' in a) return a.fail;
  const { o } = a;
  const e = data.ext;
  const title = data.title.trim();
  if (!title || title.length > 120 || !Number.isFinite(data.startsAt.getTime()) || !(OUTING_LEVELS as readonly string[]).includes(e.level) || !(OUTING_EBIKE as readonly string[]).includes(e.ebike)) return { ok: false, reason: 'invalid' };
  if (e.maxParticipants != null && (!Number.isInteger(e.maxParticipants) || e.maxParticipants < 1 || e.maxParticipants > 500)) return { ok: false, reason: 'invalid' };
  if (!['public', 'friends', 'invite'].includes(e.visibility) || (e.visibility === 'public' && o.visibility !== 'public')) return { ok: false, reason: 'invalid' };
  if (e.status !== 'planned' && e.status !== 'cancelled') return { ok: false, reason: 'invalid' };
  db.update(outing).set({
    title, description: data.description?.trim() || null, startsAt: data.startsAt, meetingLat: data.lat, meetingLon: data.lon,
    meetingLabel: data.label?.trim() || null, level: e.level, ebike: e.ebike, maxParticipants: e.maxParticipants, visibility: e.visibility,
    status: e.status, updatedAt: now,
  }).where(eq(outing.id, o.id)).run();
  emitOutingChange(db, o.id, 'Update');
  return { ok: true };
}

/** `Delete` of a local outing's `Event` by a co-organiser = cancellation (the outing is never erased, like the organiser's own). */
export function onCoorganizerDelete(db: Db, actorUrl: string, objectUrl: string | null, now = new Date()): CoorgResult {
  const a = authorize(db, actorUrl, objectUrl, now);
  if ('fail' in a) return a.fail;
  db.update(outing).set({ status: 'cancelled', updatedAt: now }).where(eq(outing.id, a.o.id)).run();
  emitOutingChange(db, a.o.id, 'Update');
  return { ok: true };
}

/** `Invite(Event)` by a co-organiser towards a remote account already known here: a `remote` invitation, the Event goes to its server. */
export function onCoorganizerInvite(db: Db, actorUrl: string, objectUrl: string | null, targetUrl: string | null, now = new Date()): CoorgResult {
  const a = authorize(db, actorUrl, objectUrl, now);
  if ('fail' in a) return a.fail;
  const target = targetUrl ? getRemoteActor(db, targetUrl) : null;
  if (!target || isDomainBlocked(db, target.domain)) return { ok: false, reason: 'invalid' };
  const live = db.select({ id: invitation.id }).from(invitation).where(and(eq(invitation.outingId, a.o.id), eq(invitation.remoteActorId, target.id))).get();
  if (!live) {
    const { tokenHash, tokenEnc } = newInviteToken();
    db.insert(invitation).values({
      outingId: a.o.id, tokenHash, tokenEnc, remoteActorId: target.id, name: (target.displayName || target.handle).slice(0, 60), origin: 'remote', createdAt: now,
    }).run();
  }
  emitRemoteInvites(db, a.o.id, [target.id]);
  return { ok: true };
}

