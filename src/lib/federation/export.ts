import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { and, asc, eq, gt, inArray, isNull, lte, ne, or, sql } from 'drizzle-orm';
import type { Db } from '@/db';
import {
  friendship, invitation, outing, outingPhoto, outingRide, outingRideMoment, outingVideo, remoteActor, remoteOuting, remoteResponse, remoteRide, track,
  user,
} from '@/db/schema';
import { listParticipants } from '@/lib/outings/participants';
import { mediaDir } from '@/lib/outings/photos';
import { videoFile } from '@/lib/outings/videos';
import { SYNCED_SOURCES } from '@/lib/tracks/upsert';
import { publicOrigin } from './config';

/**
 * Export endpoint of a moved account (#1971, epic #1887; docs/account-merge.md §4.2). The server of the main account pulls
 * everything the old account had, LOLA-style but authenticated by an HTTP signature of the `movedTo` actor: a manifest, then
 * paginated collections (`?after=<id>`, ordered by id, ≤ 100 items and ≤ 1 MB a page) and the media files (HTTP `Range`).
 * Open for 90 days after the move. Format `singletrack:export/1` (singletrack-only).
 *
 * Decision of the maintainer (2026-12-02, Q2): it is the same person, so past outings carry **every** participant's photos
 * and videos and their first names; never an email, never another participant's ridden track.
 */
export const EXPORT_FORMAT = 'singletrack:export/1';
export const EXPORT_FEATURE = 'singletrack:account-export';
export const EXPORT_WINDOW_DAYS = 90;
export const EXPORT_PAGE_ITEMS = 100;
export const EXPORT_PAGE_BYTES = 1024 * 1024;
/** Requests per minute for one export (all its URLs together). */
export const EXPORT_RATE_PER_MIN = 120;
export const EXPORT_COLLECTIONS = ['tracks', 'outings', 'rides', 'media', 'friends', 'responses'] as const;
export type ExportCollection = (typeof EXPORT_COLLECTIONS)[number];

export const exportUrl = (handle: string) => `${publicOrigin()}/ap/export/${handle}`;

export type ExportAccess = { ok: true; userId: string; handle: string; movedTo: string; expiresAt: Date } | { ok: false; status: 403 | 404 | 410 };

/**
 * Who may read the export of `handle`: only the actor the account moved to (`signer` = owner of the verified key), within
 * 90 days of the move. Unknown / not moved (or move cancelled) ⇒ 404, any other or no signature ⇒ 403, window over ⇒ 410.
 */
export function exportAccess(db: Db, handle: string, signer: string | null | undefined, now = new Date()): ExportAccess {
  const u = db.select({ id: user.id, handle: user.handle, movedTo: user.movedTo, movedAt: user.movedAt }).from(user).where(eq(user.handle, handle.toLowerCase())).get();
  if (!u?.handle || !u.movedTo || !u.movedAt) return { ok: false, status: 404 };
  if (!signer || signer !== u.movedTo) return { ok: false, status: 403 };
  const expiresAt = new Date(u.movedAt.getTime() + EXPORT_WINDOW_DAYS * 86_400_000);
  if (now >= expiresAt) return { ok: false, status: 410 };
  return { ok: true, userId: u.id, handle: u.handle, movedTo: u.movedTo, expiresAt };
}

type Scope = { userId: string; now: Date };
type LocalOuting = typeof outing.$inferSelect & { role: 'organizer' | 'guest'; invitationIds: string[] };

/** Past (not cancelled) outings of this server that I organised, or joined (answered yes / maybe, link not revoked). */
function localOutings(db: Db, s: Scope): LocalOuting[] {
  const past = and(lte(outing.startsAt, s.now), ne(outing.status, 'cancelled'));
  const mine = db.select().from(outing).where(and(past, or(eq(outing.ownerId, s.userId), eq(outing.createdBy, s.userId)))).all();
  const inv = db.select({ id: invitation.id, outingId: invitation.outingId }).from(invitation)
    .where(and(eq(invitation.userId, s.userId), isNull(invitation.revokedAt), inArray(invitation.status, ['yes', 'maybe']))).all();
  const byOuting = new Map<string, string[]>();
  for (const i of inv) byOuting.set(i.outingId, [...(byOuting.get(i.outingId) ?? []), i.id]);
  const out = new Map<string, LocalOuting>();
  for (const o of mine) out.set(o.id, { ...o, role: 'organizer', invitationIds: byOuting.get(o.id) ?? [] });
  const joined = [...byOuting.keys()].filter((id) => !out.has(id));
  if (joined.length) {
    for (const o of db.select().from(outing).where(and(past, inArray(outing.id, joined))).all()) out.set(o.id, { ...o, role: 'guest', invitationIds: byOuting.get(o.id)! });
  }
  return [...out.values()];
}

/** Past remote outings I answered yes / maybe. */
function remoteOutings(db: Db, s: Scope) {
  return db.select({ o: remoteOuting, actorUrl: remoteActor.actorUrl, answer: remoteResponse.answer }).from(remoteResponse)
    .innerJoin(remoteOuting, eq(remoteOuting.id, remoteResponse.remoteOutingId))
    .innerJoin(remoteActor, eq(remoteActor.id, remoteOuting.remoteActorId))
    .where(and(eq(remoteResponse.userId, s.userId), inArray(remoteResponse.answer, ['yes', 'maybe']), lte(remoteOuting.startsAt, s.now), ne(remoteOuting.status, 'cancelled')))
    .all();
}

/** My own ridden tracks on outings of this server (as organiser or through my invitations). */
function myRideFilter(userId: string, invitationIds: string[]) {
  return invitationIds.length
    ? or(and(eq(outingRide.authorUserId, userId), isNull(outingRide.invitationId)), inArray(outingRide.invitationId, invitationIds))!
    : and(eq(outingRide.authorUserId, userId), isNull(outingRide.invitationId))!;
}
function myInvitationIds(db: Db, userId: string): string[] {
  return db.select({ id: invitation.id }).from(invitation).where(eq(invitation.userId, userId)).all().map((r) => r.id);
}

const syncedSources = SYNCED_SOURCES as (typeof track.source.enumValues)[number][];
const myTracks = (userId: string) => and(eq(track.createdBy, userId), sql`${track.source} NOT IN (${sql.join(syncedSources.map((v) => sql`${v}`), sql`, `)})`);

/** Each collection: id-ordered items after `after`, at most `limit`. Mixed sources are merged by id. */
type Item = { id: string } & Record<string, unknown>;

function trackItems(db: Db, s: Scope, after: string, limit: number): Item[] {
  return db.select().from(track).where(and(myTracks(s.userId), gt(track.id, after))).orderBy(asc(track.id)).limit(limit).all().map((t) => ({
    id: t.id, kind: 'track', source: t.source, name: t.name, description: t.description, visibility: t.visibility, status: t.status,
    difficulty: t.difficulty, loop: t.loop, geometry: t.geometry, distanceM: t.distanceM, elevationGainM: t.elevationGainM, elevationLossM: t.elevationLossM,
    license: t.license, attribution: t.attribution, author: t.author, createdAt: t.createdAt.toISOString(), updatedAt: t.updatedAt.toISOString(),
  }));
}

function outingItems(db: Db, s: Scope, after: string, limit: number): Item[] {
  const local: Item[] = localOutings(db, s).filter((o) => o.id > after).map((o) => ({
    id: o.id, kind: 'outing', role: o.role, title: o.title, description: o.description, startsAt: o.startsAt.toISOString(), status: o.status,
    visibility: o.visibility, level: o.level, ebike: o.ebike, meeting: { lat: o.meetingLat, lon: o.meetingLon, label: o.meetingLabel },
    track: o.trackSnapshot,
    // First names and answers only (no email, no link): what the organiser's page shows.
    participants: listParticipants(db, o.id, { invitationId: o.invitationIds[0], userId: s.userId }).map((p) => ({ name: p.name, status: p.status, organizer: p.isOrganizer, me: p.isMe })),
  }));
  const remote: Item[] = remoteOutings(db, s).filter((r) => r.o.id > after).map((r) => ({
    id: r.o.id, kind: 'remoteOuting', role: 'guest', answer: r.answer, eventUrl: r.o.objectUrl, organizer: r.actorUrl, title: r.o.title,
    description: r.o.description, startsAt: r.o.startsAt.toISOString(), status: r.o.status, visibility: r.o.visibility, level: r.o.level, ebike: r.o.ebike,
    meeting: { lat: r.o.meetingLat, lon: r.o.meetingLon, label: r.o.meetingLabel }, track: r.o.track,
  }));
  return mergeById(local, remote, limit);
}

function rideItems(db: Db, s: Scope, after: string, limit: number): Item[] {
  const local = db.select().from(outingRide).where(and(myRideFilter(s.userId, myInvitationIds(db, s.userId)), gt(outingRide.id, after))).orderBy(asc(outingRide.id)).limit(limit).all();
  const moments = local.length ? db.select().from(outingRideMoment).where(inArray(outingRideMoment.rideId, local.map((r) => r.id))).all() : [];
  const outingOf = new Map(local.length ? db.select({ id: outing.id, title: outing.title, startsAt: outing.startsAt }).from(outing).where(inArray(outing.id, [...new Set(local.map((r) => r.outingId))])).all().map((o) => [o.id, o]) : []);
  // `title` / `startsAt` (#1974): the outing's, so the importer can name the history entry it creates for the ride.
  const localItems: Item[] = local.map((r) => ({
    id: r.id, kind: 'ride', outing: r.outingId, title: outingOf.get(r.outingId)?.title ?? null, startsAt: outingOf.get(r.outingId)?.startsAt.toISOString() ?? null, geometry: r.geometry, distanceM: r.distanceM, gainM: r.gainM, movingSec: r.movingSec, elapsedSec: r.elapsedSec,
    times: r.times, moments: moments.filter((m) => m.rideId === r.id).map((m) => ({ lat: m.lat, lon: m.lon, at: m.at, name: m.name, type: m.type })),
    createdAt: r.createdAt.toISOString(),
  }));
  const remote: Item[] = db.select({ r: remoteRide, eventUrl: remoteOuting.objectUrl, title: remoteOuting.title, startsAt: remoteOuting.startsAt }).from(remoteRide).innerJoin(remoteOuting, eq(remoteOuting.id, remoteRide.remoteOutingId))
    .where(and(eq(remoteRide.userId, s.userId), gt(remoteRide.id, after))).orderBy(asc(remoteRide.id)).limit(limit).all().map(({ r, eventUrl, title, startsAt }) => ({
      id: r.id, kind: 'remoteRide', outing: r.remoteOutingId, eventUrl, title, startsAt: startsAt.toISOString(), geometry: r.geometry, distanceM: r.distanceM, gainM: r.gainM, movingSec: r.movingSec,
      elapsedSec: r.elapsedSec, times: r.times, moments: [], createdAt: r.updatedAt.toISOString(),
    }));
  return mergeById(localItems, remote, limit);
}

type MediaRow = { id: string; type: 'photo' | 'video'; outingId: string; invitationId: string | null; authorUserId: string | null; width: number; height: number; lat: number | null; lon: number | null; takenAt: number | null; durationMs?: number; createdAt: Date };

function mediaFile(m: { id: string; type: 'photo' | 'video'; outingId: string }, dir = mediaDir()): string {
  return m.type === 'photo' ? join(dir, m.outingId, `${m.id}.jpg`) : videoFile(dir, m.outingId, m.id, 'mp4');
}
const fileSize = (f: string) => (existsSync(f) ? statSync(f).size : null);

/** Media of my past local outings, every participant's (Q2); videos only once converted. */
function mediaRows(db: Db, outingIds: string[], after: string, limit: number): MediaRow[] {
  if (!outingIds.length) return [];
  const photos: MediaRow[] = db.select().from(outingPhoto).where(and(inArray(outingPhoto.outingId, outingIds), gt(outingPhoto.id, after))).orderBy(asc(outingPhoto.id)).limit(limit).all()
    .map((p) => ({ ...p, type: 'photo' as const }));
  const videos: MediaRow[] = db.select().from(outingVideo).where(and(inArray(outingVideo.outingId, outingIds), eq(outingVideo.status, 'ready'), gt(outingVideo.id, after)))
    .orderBy(asc(outingVideo.id)).limit(limit).all().map((v) => ({ ...v, type: 'video' as const }));
  return [...photos, ...videos].sort((a, b) => (a.id < b.id ? -1 : 1)).slice(0, limit);
}

function mediaItems(db: Db, s: Scope, handle: string, after: string, limit: number): Item[] {
  const outings = localOutings(db, s);
  const rows = mediaRows(db, outings.map((o) => o.id), after, limit);
  const invIds = [...new Set(rows.flatMap((r) => (r.invitationId ? [r.invitationId] : [])))];
  const userIds = [...new Set(rows.flatMap((r) => (r.authorUserId ? [r.authorUserId] : [])))];
  const invNames = new Map(invIds.length ? db.select({ id: invitation.id, name: invitation.name, userId: invitation.userId }).from(invitation).where(inArray(invitation.id, invIds)).all().map((i) => [i.id, i]) : []);
  const userNames = new Map(userIds.length ? db.select({ id: user.id, name: user.name }).from(user).where(inArray(user.id, userIds)).all().map((u) => [u.id, u.name]) : []);
  const myInv = new Set(outings.flatMap((o) => o.invitationIds));
  return rows.map((m) => {
    const inv = m.invitationId ? invNames.get(m.invitationId) : undefined;
    const mine = m.invitationId ? myInv.has(m.invitationId) || inv?.userId === s.userId : m.authorUserId === s.userId;
    return {
      id: m.id, kind: m.type, outing: m.outingId, mine, author: inv?.name ?? (m.authorUserId ? userNames.get(m.authorUserId) ?? null : null),
      width: m.width, height: m.height, takenAt: m.takenAt, pos: m.lat !== null && m.lon !== null ? { lat: m.lat, lon: m.lon } : null,
      ...(m.durationMs !== undefined ? { durationMs: m.durationMs } : {}), size: fileSize(mediaFile(m)),
      contentType: m.type === 'photo' ? 'image/jpeg' : 'video/mp4', url: `${exportUrl(handle)}/media/${m.id}`, createdAt: m.createdAt.toISOString(),
    };
  });
}

function friendItems(db: Db, s: Scope, after: string, limit: number): Item[] {
  const rows = db.select().from(friendship)
    .where(and(eq(friendship.status, 'accepted'), or(eq(friendship.requesterId, s.userId), eq(friendship.addresseeId, s.userId)), gt(friendship.id, after)))
    .orderBy(asc(friendship.id)).limit(limit).all();
  const out: Item[] = [];
  for (const f of rows) {
    if (f.remoteActorId) {
      const a = db.select({ actorUrl: remoteActor.actorUrl, name: remoteActor.displayName, handle: remoteActor.handle }).from(remoteActor).where(eq(remoteActor.id, f.remoteActorId)).get();
      if (a) out.push({ id: f.id, kind: 'friend', actor: a.actorUrl, name: a.name ?? a.handle });
      continue;
    }
    const other = f.requesterId === s.userId ? f.addresseeId : f.requesterId;
    const u = other ? db.select({ handle: user.handle, name: user.name }).from(user).where(eq(user.id, other)).get() : undefined;
    // A local friend is exported as their actor on this server; an account without a handle cannot be followed from elsewhere.
    if (u?.handle) out.push({ id: f.id, kind: 'friend', actor: `${publicOrigin()}/ap/users/${u.handle}`, name: u.name });
  }
  return out;
}

/** My answers to upcoming remote outings, to be sent again by the main account. */
function responseItems(db: Db, s: Scope, after: string, limit: number): Item[] {
  return db.select({ r: remoteResponse, eventUrl: remoteOuting.objectUrl, startsAt: remoteOuting.startsAt }).from(remoteResponse)
    .innerJoin(remoteOuting, eq(remoteOuting.id, remoteResponse.remoteOutingId))
    .where(and(eq(remoteResponse.userId, s.userId), inArray(remoteResponse.answer, ['yes', 'maybe', 'no']), gt(remoteOuting.startsAt, s.now), ne(remoteOuting.status, 'cancelled'), gt(remoteResponse.remoteOutingId, after)))
    .orderBy(asc(remoteResponse.remoteOutingId)).limit(limit).all()
    .map(({ r, eventUrl, startsAt }) => ({ id: r.remoteOutingId, kind: 'response', eventUrl, answer: r.answer, state: r.state, startsAt: startsAt.toISOString() }));
}

function mergeById(a: Item[], b: Item[], limit: number): Item[] {
  return [...a, ...b].sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0)).slice(0, limit);
}

function collect(db: Db, s: Scope, handle: string, c: ExportCollection, after: string, limit: number): Item[] {
  switch (c) {
    case 'tracks': return trackItems(db, s, after, limit);
    case 'outings': return outingItems(db, s, after, limit);
    case 'rides': return rideItems(db, s, after, limit);
    case 'media': return mediaItems(db, s, handle, after, limit);
    case 'friends': return friendItems(db, s, after, limit);
    case 'responses': return responseItems(db, s, after, limit);
  }
}

export const isExportCollection = (c: string): c is ExportCollection => (EXPORT_COLLECTIONS as readonly string[]).includes(c);

/**
 * One page of a collection: items with an id above `after`, ordered by id, at most 100 and about 1 MB (always at least one
 * item, so a single large track still goes through). `next` = URL of the following page, `null` at the end.
 */
export function exportPage(db: Db, a: Extract<ExportAccess, { ok: true }>, c: ExportCollection, after = '', now = new Date()) {
  const s = { userId: a.userId, now };
  const items = collect(db, s, a.handle, c, after, EXPORT_PAGE_ITEMS + 1);
  const page: Item[] = [];
  let bytes = 0;
  for (const it of items.slice(0, EXPORT_PAGE_ITEMS)) {
    const n = Buffer.byteLength(JSON.stringify(it));
    if (page.length && bytes + n > EXPORT_PAGE_BYTES) break;
    page.push(it);
    bytes += n;
  }
  const more = page.length < items.length;
  const base = `${exportUrl(a.handle)}/${c}`;
  return {
    format: EXPORT_FORMAT, type: 'singletrack:ExportPage', id: after ? `${base}?after=${encodeURIComponent(after)}` : base, collection: c, items: page,
    next: more ? `${base}?after=${encodeURIComponent(page[page.length - 1].id)}` : null,
  };
}

/** All the items of a collection (manifest counts and sizes). Cheap enough for one account; never served as such. */
function all(db: Db, s: Scope, handle: string, c: ExportCollection): Item[] {
  return collect(db, s, handle, c, '', Number.MAX_SAFE_INTEGER);
}

/** Manifest: who, until when, and per collection its count, an approximate size in bytes and its first page. */
export function exportManifest(db: Db, a: Extract<ExportAccess, { ok: true }>, now = new Date()) {
  const s = { userId: a.userId, now };
  const base = exportUrl(a.handle);
  const collections = Object.fromEntries(EXPORT_COLLECTIONS.map((c) => {
    const items = all(db, s, a.handle, c);
    const json = items.reduce((n, it) => n + Buffer.byteLength(JSON.stringify(it)), 0);
    const files = c === 'media' ? items.reduce((n, it) => n + (typeof it.size === 'number' ? it.size : 0), 0) : 0;
    return [c, { count: items.length, bytes: json, ...(c === 'media' ? { fileBytes: files } : {}), first: `${base}/${c}` }];
  }));
  return {
    format: EXPORT_FORMAT, type: 'singletrack:ExportManifest', id: base, actor: `${publicOrigin()}/ap/users/${a.handle}`, movedTo: a.movedTo,
    expiresAt: a.expiresAt.toISOString(), pageItems: EXPORT_PAGE_ITEMS, pageBytes: EXPORT_PAGE_BYTES, collections,
  };
}

/** File of an exported media (photo JPEG or converted MP4), only if it belongs to a past outing of the export. */
export function exportMediaFile(db: Db, a: Extract<ExportAccess, { ok: true }>, id: string, now = new Date(), dir = mediaDir()): { path: string; contentType: string } | null {
  const outingIds = new Set(localOutings(db, { userId: a.userId, now }).map((o) => o.id));
  const p = db.select({ id: outingPhoto.id, outingId: outingPhoto.outingId }).from(outingPhoto).where(eq(outingPhoto.id, id)).get();
  const v = p ? undefined : db.select({ id: outingVideo.id, outingId: outingVideo.outingId, status: outingVideo.status }).from(outingVideo).where(eq(outingVideo.id, id)).get();
  const m = p ? { ...p, type: 'photo' as const } : v && v.status === 'ready' ? { ...v, type: 'video' as const } : null;
  if (!m || !outingIds.has(m.outingId)) return null;
  const path = mediaFile(m, dir);
  return existsSync(path) ? { path, contentType: m.type === 'photo' ? 'image/jpeg' : 'video/mp4' } : null;
}
