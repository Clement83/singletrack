import { randomUUID } from 'node:crypto';
import { and, desc, eq, inArray, isNull } from 'drizzle-orm';
import { Temporal } from '@js-temporal/polyfill';
import { Accept, Create, Delete, Document, Event, Flag, Join, Leave, Place, PUBLIC_COLLECTION, Reject, TentativeAccept, Tombstone, Update } from '@fedify/vocab';
import type { Db } from '@/db';
import {
  federationReport, invitation, outing, outingCoorganizer, remoteActor, remoteActorBlock, remoteOuting, remoteResponse, user,
  OUTING_EBIKE, OUTING_LEVELS, OUTING_STATUS, OUTING_VISIBILITIES, type OutingRow,
} from '@/db/schema';
import { simplifyGeometry } from '@/lib/geo';
import { isRemoteFriend, remoteFriendActorIds } from '@/lib/friends';
import { sendInBackground, sendMail, type Mailer } from '@/lib/mail';
import { friendInviteMail } from '@/lib/mail-templates';
import { formatOutingDate } from '@/lib/format';
import { DEFAULT_LOCALE, isLocale } from '@/i18n/config';
import { countYes, isClosed } from '@/lib/outings/service';
import { newInviteToken } from '@/lib/outings/tokens';
import type { TrackSnapshot } from '@/lib/outings/snapshot';
import { federationEnabled, publicOrigin } from './config';
import { getFederation } from './index';
import { getHandle, userIdByHandle } from './handle';
import { dupIdAttachmentsForHandle } from './dup-id';
import { getRemoteActor } from './remote-actors';
import { cacheHasRoom, isActorBlocked, isDomainBlocked, logRefusal, pruneRemoteOutings } from './moderation';
import { consumeClaim, readClaim } from './claims';

/**
 * Outings across servers (#1476, docs/federation.md §5 "Outings" and §10). **The organiser's server remains the
 * reference** (answers, seats, status); the others keep a cached copy (`remote_outing`).
 *
 * - object: `Event` (`name`, `content`, `startTime`, `location` = `Place` lat/lon) + a `singletrack:outing` attachment
 *   (JSON in a `data:` URL) carrying what the ActivityStreams vocabulary lacks: frozen track (simplified GeoJSON, stats,
 *   attribution, licence), seats, level, e-bike, status, number of "I'm in";
 * - addressing: public = `Public`; friends = private `friends` collection (never enumerable); invitation only = **only**
 *   the server of each invited remote friend (one activity per guest, never the list of the others);
 * - answers from a remote account: `Join` (I'm in) / `TentativeAccept` (maybe) / `Leave` (no) → `Accept` / `Reject(Join)` (reason in `summary`);
 * - never sent: `/i/<token>`, guests without an account, buddy book, emails, drafts, the track slug.
 * The logic here has no network: it produces messages (`OutingMsg`, raw data) for an injectable `OutingDeliver` (tests).
 */

export type Addressing = 'public' | 'friends' | 'invite';
type ActorRow = typeof remoteActor.$inferSelect;

/** What the `Event` carries beyond ActivityStreams. */
export type OutingExt = {
  v: 1;
  level: OutingRow['level'];
  ebike: OutingRow['ebike'];
  visibility: OutingRow['visibility'];
  maxParticipants: number | null;
  yesCount: number;
  status: OutingRow['status'];
  track: TrackSnapshot | null;
  /** #1976: only in the copy addressed to a co-organiser's account ("you may edit / cancel this outing"). */
  coorg?: true;
};

export type EventData = {
  objectUrl: string;
  actorUrl: string;
  title: string;
  description: string | null;
  startsAt: Date;
  lat: number;
  lon: number;
  label: string | null;
  ext: OutingExt;
};

export type OutingMsg =
  | { t: 'event'; verb: 'Create' | 'Update'; data: EventData; addressing: Addressing }
  | { t: 'delete'; objectUrl: string }
  /** `claimUrl` (#1822): claim from a personal / group link, sent as the activity's `instrument`. */
  | { t: 'join'; joinId: string; objectUrl: string; answer: 'yes' | 'maybe' | 'no'; claimUrl?: string }
  | { t: 'join-result'; joinUrl: string; accepted: boolean; reason?: string }
  | { t: 'flag'; objectUrl: string; reason: string | null };
export type OutingDeliver = (handle: string, to: ActorRow, msg: OutingMsg) => Promise<void>;

export const outingObjectUrl = (id: string) => `${publicOrigin()}/ap/outings/${id}`;
export const joinUrl = (id: string) => `${publicOrigin()}/ap/joins/${id}`;
export const friendsCollectionUrl = (handle: string) => `${publicOrigin()}/ap/users/${handle}/friends`;
const OUTING_PATH = /^\/ap\/outings\/([A-Za-z0-9-]+)$/;
const JOIN_PATH = /^\/ap\/joins\/([A-Za-z0-9-]+)$/;

/** Id of an outing **of this instance** designated by the URL of its `Event`, otherwise null (other origin, other path). */
export function localOutingId(url: string | null | undefined): string | null {
  try {
    const u = new URL(url ?? '');
    return u.origin === publicOrigin() ? OUTING_PATH.exec(u.pathname)?.[1] ?? null : null;
  } catch { return null; }
}
export function localJoinId(url: string | null | undefined): string | null {
  try {
    const u = new URL(url ?? '');
    return u.origin === publicOrigin() ? JOIN_PATH.exec(u.pathname)?.[1] ?? null : null;
  } catch { return null; }
}

/** Who organises: the owner, otherwise (frozen public outing) whoever proposed it. */
export const organizerOf = (o: Pick<OutingRow, 'ownerId' | 'createdBy'>) => o.ownerId ?? o.createdBy;

// ───────────────────────── Event serialisation ─────────────────────────

const MAX_EXT_BYTES = 600_000;
const DATA_PREFIX = 'data:application/json;base64,';
export const EXT_NAME = 'singletrack:outing';

/** Track for delivery: without the slug (the organiser's secret link `/t/<uuid>`), simplified further if the payload is large. */
function exportExt(ext: OutingExt): string {
  let json = '';
  for (const tol of [5, 10, 20, 40, 80]) {
    const track = ext.track ? { ...ext.track, slug: '', geometry: tol === 5 ? ext.track.geometry : simplifyGeometry(ext.track.geometry, tol) } : null;
    json = JSON.stringify({ ...ext, track });
    if (json.length <= MAX_EXT_BYTES) break;
  }
  return `${DATA_PREFIX}${Buffer.from(json).toString('base64')}`;
}

export function buildEvent(data: EventData, addressing: { to: URL[]; cc?: URL[] }): Event {
  return new Event({
    id: new URL(data.objectUrl),
    attribution: new URL(data.actorUrl),
    name: data.title,
    content: data.description,
    startTime: Temporal.Instant.fromEpochMilliseconds(data.startsAt.getTime()),
    location: new Place({ name: data.label, latitude: data.lat, longitude: data.lon }),
    attachments: [new Document({ name: EXT_NAME, mediaType: 'application/json', url: new URL(exportExt(data.ext)) })],
    tos: addressing.to,
    ccs: addressing.cc ?? [],
  });
}

const oneOf = <T extends string>(list: readonly T[], v: unknown, fallback: T): T => (list as readonly string[]).includes(v as string) ? (v as T) : fallback;
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const str = (v: unknown, max: number): string | null => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);

/** A received GeoJSON line: `LineString` / `MultiLineString` of finite [lon, lat(, ele)] numbers, 100,000 points at most; null otherwise. */
export function sanitizeGeometry(raw: unknown): TrackSnapshot['geometry'] | null {
  const g = raw as { type?: unknown; coordinates?: unknown } | null | undefined;
  if (!g || (g.type !== 'LineString' && g.type !== 'MultiLineString') || !Array.isArray(g.coordinates)) return null;
  const lines = (g.type === 'LineString' ? [g.coordinates] : g.coordinates) as unknown[];
  let points = 0;
  for (const line of lines) {
    if (!Array.isArray(line)) return null;
    for (const p of line) {
      if (!Array.isArray(p) || p.length < 2 || p.length > 3 || !p.every((n) => typeof n === 'number' && Number.isFinite(n))) return null;
      if (++points > 100_000) return null;
    }
  }
  return { type: g.type, coordinates: g.coordinates } as TrackSnapshot['geometry'];
}

function sanitizeTrack(raw: unknown): TrackSnapshot | null {
  const t = raw as Partial<TrackSnapshot> | null;
  const g = sanitizeGeometry(t?.geometry);
  if (!t || !g) return null;
  const bbox = Array.isArray(t.bbox) && t.bbox.length === 4 && t.bbox.every((n) => num(n) != null) ? (t.bbox as TrackSnapshot['bbox']) : null;
  const start = Array.isArray(t.start) && t.start.length === 2 && t.start.every((n) => num(n) != null) ? (t.start as [number, number]) : null;
  if (!bbox || !start || num(t.distanceM) == null) return null;
  return {
    slug: '', name: str(t.name, 120) ?? '', geometry: g, bbox, start,
    distanceM: t.distanceM as number, elevationGainM: num(t.elevationGainM), elevationLossM: num(t.elevationLossM),
    minEle: num(t.minEle), maxEle: num(t.maxEle),
    difficulty: (['green', 'blue', 'red', 'black'] as const).find((d) => d === t.difficulty) ?? null,
    loop: t.loop === true, source: oneOf(['utagawa', 'osm', 'geotrek', 'gpx', 'manual', 'edited', 'datatourisme'] as const, t.source, 'gpx'),
    license: str(t.license, 200), attribution: str(t.attribution, 300), author: str(t.author, 120), sourceUrl: str(t.sourceUrl, 500),
    takenAt: str(t.takenAt, 40) ?? new Date().toISOString(),
  };
}

/** Reads the `singletrack:outing` extension; values outside the enumerations fall back to the default, nothing is run or followed. */
export function parseExt(href: string | null | undefined): OutingExt | null {
  if (!href || !href.startsWith(DATA_PREFIX) || href.length > MAX_EXT_BYTES * 1.4) return null;
  let raw: Record<string, unknown>;
  try { raw = JSON.parse(Buffer.from(href.slice(DATA_PREFIX.length), 'base64').toString('utf8')); } catch { return null; }
  if (!raw || typeof raw !== 'object' || raw.v !== 1) return null;
  const max = num(raw.maxParticipants);
  return {
    v: 1,
    level: oneOf(OUTING_LEVELS, raw.level, 'sportif'),
    ebike: oneOf(OUTING_EBIKE, raw.ebike, 'yes'),
    visibility: oneOf(OUTING_VISIBILITIES, raw.visibility, 'invite'),
    maxParticipants: max != null && max >= 1 && max <= 500 ? Math.floor(max) : null,
    yesCount: Math.min(Math.max(Math.floor(num(raw.yesCount) ?? 0), 0), 10_000),
    status: oneOf(OUTING_STATUS, raw.status, 'planned'),
    track: sanitizeTrack(raw.track),
    ...(raw.coorg === true ? { coorg: true as const } : {}),
  };
}

/** Fedify `Event` → data (null if incomplete: date, place or id missing). */
export async function parseEvent(ev: Event): Promise<EventData | null> {
  const id = ev.id?.href;
  const actor = ev.attributionId?.href;
  const title = str(ev.name?.toString(), 120);
  const start = ev.startTime;
  const place = await ev.getLocation();
  if (!id || !actor || !title || !start || !(place instanceof Place)) return null;
  const lat = place.latitude, lon = place.longitude;
  if (typeof lat !== 'number' || typeof lon !== 'number' || Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  let ext: OutingExt | null = null;
  for await (const a of ev.getAttachments()) {
    if (a instanceof Document && a.name?.toString() === EXT_NAME) { ext = parseExt(a.url instanceof URL ? a.url.href : a.url?.href?.href); break; }
  }
  return {
    objectUrl: id, actorUrl: actor, title, description: str(ev.content?.toString(), 2000),
    startsAt: new Date(start.epochMilliseconds), lat, lon, label: str(place.name?.toString(), 120),
    ext: ext ?? { v: 1, level: 'sportif', ebike: 'yes', visibility: 'invite', maxParticipants: null, yesCount: 0, status: 'planned', track: null },
  };
}

// ───────────────────────── Organiser side ─────────────────────────

export function eventData(db: Db, o: OutingRow): EventData | null {
  const org = organizerOf(o);
  const handle = org ? getHandle(db, org).handle : null;
  if (!handle) return null;
  return {
    objectUrl: outingObjectUrl(o.id), actorUrl: `${publicOrigin()}/ap/users/${handle}`,
    title: o.title, description: o.description, startsAt: o.startsAt, lat: o.meetingLat, lon: o.meetingLon, label: o.meetingLabel,
    ext: { v: 1, level: o.level, ebike: o.ebike, visibility: o.visibility, maxParticipants: o.maxParticipants, yesCount: countYes(db, o.id), status: o.status, track: o.trackSnapshot },
  };
}

/** Recipient servers: the organiser's remote friends (public, friends) and remote guests (every visibility). */
export function recipientsOf(db: Db, o: OutingRow): ActorRow[] {
  const org = organizerOf(o);
  if (!org) return [];
  const ids = new Set(
    db.select({ r: invitation.remoteActorId }).from(invitation).where(and(eq(invitation.outingId, o.id), isNull(invitation.revokedAt))).all().flatMap((r) => (r.r ? [r.r] : [])),
  );
  // Invitation only: **only** the guests. A friend who is not invited receives nothing.
  if (o.visibility !== 'invite') for (const id of remoteFriendActorIds(db, org)) ids.add(id);
  return ids.size ? db.select().from(remoteActor).where(inArray(remoteActor.id, [...ids])).all() : [];
}

export type OutingFedDeps = { deliver: OutingDeliver };

async function send(db: Db, deps: OutingFedDeps, handle: string, to: ActorRow, msg: OutingMsg) {
  if (!federationEnabled() || isDomainBlocked(db, to.domain)) return; // a blocked server receives nothing
  try { await deps.deliver(handle, to, msg); } catch (e) { console.warn('[federation] envoi sortie', msg.t, e instanceof Error ? e.message : e); }
}

/** `Create` / `Update(Event)` of an outing to all its recipients (addressing according to visibility). */
export async function publishOuting(db: Db, outingId: string, verb: 'Create' | 'Update', deps: OutingFedDeps = defaultOutingDeps): Promise<void> {
  const o = db.select().from(outing).where(eq(outing.id, outingId)).get();
  const data = o && eventData(db, o);
  if (!o || !data) return;
  const handle = getHandle(db, organizerOf(o)!).handle!;
  const coorg = new Set(db.select({ a: outingCoorganizer.remoteActorId }).from(outingCoorganizer).where(eq(outingCoorganizer.outingId, o.id)).all().map((r) => r.a));
  const sent = new Set<string>();
  for (const to of recipientsOf(db, o)) {
    sent.add(to.id);
    // A co-organiser (#1976) gets its own copy, addressed to it alone and flagged: its server shows the organiser actions.
    if (coorg.has(to.id)) await send(db, deps, handle, to, { t: 'event', verb, data: { ...data, ext: { ...data.ext, coorg: true } }, addressing: 'invite' });
    else await send(db, deps, handle, to, { t: 'event', verb, data, addressing: o.visibility });
  }
  if (!coorg.size) return;
  for (const to of db.select().from(remoteActor).where(inArray(remoteActor.id, [...coorg].filter((id) => !sent.has(id)))).all()) {
    await send(db, deps, handle, to, { t: 'event', verb: 'Update', data: { ...data, ext: { ...data.ext, coorg: true } }, addressing: 'invite' });
  }
}

/** `Create` to these remote friends only ("invitation only": each guest's server, nobody else). */
export async function publishToActors(db: Db, outingId: string, remoteActorIds: string[], deps: OutingFedDeps = defaultOutingDeps): Promise<void> {
  const o = db.select().from(outing).where(eq(outing.id, outingId)).get();
  const data = o && eventData(db, o);
  if (!o || !data || !remoteActorIds.length) return;
  const handle = getHandle(db, organizerOf(o)!).handle!;
  for (const to of db.select().from(remoteActor).where(inArray(remoteActor.id, remoteActorIds)).all()) await send(db, deps, handle, to, { t: 'event', verb: 'Create', data, addressing: 'invite' });
}

/** Removal of a remote guest: `Delete(Event)` to their server only. */
export async function retractFromActor(db: Db, outingId: string, remoteActorId: string, deps: OutingFedDeps = defaultOutingDeps): Promise<void> {
  const o = db.select().from(outing).where(eq(outing.id, outingId)).get();
  const to = db.select().from(remoteActor).where(eq(remoteActor.id, remoteActorId)).get();
  const handle = o && organizerOf(o) ? getHandle(db, organizerOf(o)!).handle : null;
  if (o && to && handle) await send(db, deps, handle, to, { t: 'delete', objectUrl: outingObjectUrl(o.id) });
}

/**
 * `Join` / `TentativeAccept` / `Leave` from a remote account on an outing of this instance. Same rules as for a local account
 * (visibility, closed outing, seats). Without rights: silence (the outing's existence is not confirmed).
 * Answer: `Accept` / `Reject` (reason `full` / `closed` / `forbidden`) then `Update(Event)` to that server only (up-to-date state).
 *
 * `claimUrl` (#1822, the activity's `instrument`): a valid claim of **this** outing proves the link was followed, so a stranger
 * is accepted. Personal claim: that invitation gets the remote actor (already attached to another account ⇒ `forbidden`), its
 * name, answers, rides and photos stay on the same row; group claim: new `remote` invitation. The claim is consumed only by an
 * accepted answer; an invalid or expired claim falls back to the usual rule.
 */
export async function onRemoteResponse(
  db: Db, actorUrl: string, objectUrl: string | null, answer: 'yes' | 'maybe' | 'no', joinUrlStr: string | null,
  deps: OutingFedDeps = defaultOutingDeps, claimUrl: string | null = null,
): Promise<void> {
  const actor = getRemoteActor(db, actorUrl);
  const id = localOutingId(objectUrl);
  const o = id ? db.select().from(outing).where(eq(outing.id, id)).get() : undefined;
  const org = o && organizerOf(o);
  const handle = org ? getHandle(db, org).handle : null;
  if (!actor || !o || !org || !handle) return;
  if (isDomainBlocked(db, actor.domain) || isActorBlocked(db, org, actor.id)) return;

  const now = new Date();
  const byActor = db.select().from(invitation).where(and(eq(invitation.outingId, o.id), eq(invitation.remoteActorId, actor.id))).get();
  const found = claimUrl && !byActor ? readClaim(db, claimUrl, now) : null;
  const claim = found && found.outing.id === o.id ? found.claim : null;
  const claimed = claim?.kind === 'personal' && claim.invitationId
    ? db.select().from(invitation).where(eq(invitation.id, claim.invitationId)).get() : undefined;
  const mine = byActor ?? claimed;
  const allowed = o.visibility === 'public' || !!mine || !!claim || (o.visibility === 'friends' && remoteFriendActorIds(db, org).includes(actor.id));
  if (!allowed) return;
  const reply = async (accepted: boolean, reason?: string) => {
    if (joinUrlStr) await send(db, deps, handle, actor, { t: 'join-result', joinUrl: joinUrlStr, accepted, reason });
    const data = eventData(db, o);
    if (data) await send(db, deps, handle, actor, { t: 'event', verb: 'Update', data: { ...data, ext: { ...data.ext, yesCount: countYes(db, o.id) } }, addressing: o.visibility });
  };
  if (claimed && (claimed.userId || (claimed.remoteActorId && claimed.remoteActorId !== actor.id))) return reply(false, 'forbidden');
  if (mine?.revokedAt) return reply(false, 'forbidden');
  if (isClosed(o)) return reply(false, 'closed');
  if (answer === 'yes' && mine?.status !== 'yes' && o.maxParticipants != null && countYes(db, o.id, mine?.id) >= o.maxParticipants) return reply(false, 'full');
  // Single use (`used_at IS NULL` condition): a claim consumed meanwhile proves nothing any more.
  if (claim && !consumeClaim(db, claim.id, actor.id, now)) return;

  if (claimed && claim && !byActor) {
    // Attaching (decision 8 of #1820): the same answer as the current one changes nothing but the remote actor.
    const same = claimed.status === answer;
    db.update(invitation).set({ remoteActorId: actor.id, updatedAt: now, ...(same ? {} : { status: answer, respondedAt: now }) })
      .where(and(eq(invitation.id, claimed.id), isNull(invitation.userId), isNull(invitation.remoteActorId))).run();
  } else if (mine) {
    db.update(invitation).set({ status: answer, respondedAt: now, updatedAt: now }).where(eq(invitation.id, mine.id)).run();
  } else if (answer !== 'no') {
    const { tokenHash } = newInviteToken();
    db.insert(invitation).values({
      outingId: o.id, tokenHash, tokenEnc: null, remoteActorId: actor.id, name: (actor.displayName || actor.handle).slice(0, 60),
      origin: 'remote', status: answer, respondedAt: now,
    }).run();
  }
  await reply(true);
}

/**
 * `GET /ap/outings/<id>` (#1476, #1822): a public outing is served to anyone (`to` = Public). A non-public one only with a valid
 * claim of that outing (`?claim=<code>`) or to a signing actor attached to a live invitation of it; `to` = that actor only.
 */
export function eventForReader(db: Db, outingId: string, reader: { claim?: string | null; signerUrl?: string | null }): { data: EventData; to: string[] } | null {
  const o = db.select().from(outing).where(eq(outing.id, outingId)).get();
  const data = o ? eventData(db, o) : null;
  if (!o || !data) return null;
  if (o.visibility === 'public') return { data, to: [PUBLIC_COLLECTION.href] };
  let signerHost: string | null = null;
  try { signerHost = reader.signerUrl ? new URL(reader.signerUrl).host : null; } catch { return null; }
  if (signerHost && isDomainBlocked(db, signerHost)) return null;
  const found = reader.claim ? readClaim(db, reader.claim) : null;
  const byClaim = found?.outing.id === o.id;
  const signer = reader.signerUrl ? getRemoteActor(db, reader.signerUrl) : undefined;
  const bySigner = !!signer && !!db.select({ id: invitation.id }).from(invitation)
    .where(and(eq(invitation.outingId, o.id), eq(invitation.remoteActorId, signer.id), isNull(invitation.revokedAt))).get();
  if (!byClaim && !bySigner) return null;
  return { data, to: reader.signerUrl ? [reader.signerUrl] : [] };
}

// ───────────────────────── Guest side (cache of remote outings) ─────────────────────────

const baseUrl = () => (process.env.BETTER_AUTH_URL ?? '').replace(/\/+$/, '');

/**
 * `Create` / `Update(Event)` received: updates the cached copy. Refused if the object is not the signing actor's or is hosted
 * elsewhere. `localHandles` = accounts of this instance named in `to`: for an invitation ("invitation only"), only those
 * who are friends of the organiser are kept (no invitation from a stranger) and receive an email.
 */
export function onEvent(
  db: Db, actorUrl: string, data: EventData, localHandles: string[], mailer: Mailer = sendMail, now = new Date(),
): { id: string; created: boolean } | null {
  const actor = getRemoteActor(db, actorUrl);
  if (!actor || data.actorUrl !== actor.actorUrl || new URL(data.objectUrl).host !== new URL(actor.actorUrl).host) return null;
  const e = data.ext;
  const values: Omit<typeof remoteOuting.$inferInsert, 'objectUrl' | 'fetchedAt'> = {
    remoteActorId: actor.id, title: data.title, description: data.description, startsAt: data.startsAt,
    meetingLat: data.lat, meetingLon: data.lon, meetingLabel: data.label, level: e.level, ebike: e.ebike,
    track: e.track, status: e.status, visibility: e.visibility, maxParticipants: e.maxParticipants, yesCount: e.yesCount, updatedAt: now,
  };
  const coorgUid = e.coorg ? localHandles.map((h) => userIdByHandle(db, h)).find((u): u is string => !!u) : undefined;
  if (coorgUid) values.coorgUserId = coorgUid;
  const existing = db.select().from(remoteOuting).where(eq(remoteOuting.objectUrl, data.objectUrl)).get();
  // An outing belongs to its organiser: another actor does not change it.
  if (existing && existing.remoteActorId !== actor.id) return null;
  if (isDomainBlocked(db, actor.domain)) return null;
  pruneRemoteOutings(db, now);
  // Cap on copies per server: a new outing beyond it is refused (updates go through).
  if (!existing && !cacheHasRoom(db, actor.id)) { logRefusal(db, { domain: actor.domain, reason: 'cache_full', activity: 'Create' }); return null; }
  let id = existing?.id;
  if (existing) db.update(remoteOuting).set(values).where(eq(remoteOuting.id, existing.id)).run();
  else id = db.insert(remoteOuting).values({ ...values, objectUrl: data.objectUrl, fetchedAt: now }).returning({ id: remoteOuting.id }).get().id;

  if (e.visibility === 'invite') {
    for (const h of localHandles) {
      const uid = userIdByHandle(db, h);
      if (!uid || !isRemoteFriend(db, uid, actor.actorUrl) || isActorBlocked(db, uid, actor.id)) continue;
      const had = db.select().from(remoteResponse).where(and(eq(remoteResponse.remoteOutingId, id!), eq(remoteResponse.userId, uid))).get();
      if (had) continue;
      db.insert(remoteResponse).values({ remoteOutingId: id!, userId: uid }).run();
      const u = db.select({ email: user.email, locale: user.locale }).from(user).where(eq(user.id, uid)).get();
      if (u) {
        const locale = isLocale(u.locale) ? u.locale : DEFAULT_LOCALE;
        sendInBackground(mailer, friendInviteMail(u.email, {
          inviter: actor.displayName || actor.handle, title: data.title, date: formatOutingDate(data.startsAt, locale), url: `${baseUrl()}/sorties/distante/${id}`,
        }, locale));
      }
    }
  }
  return { id: id!, created: !existing };
}

/** `Delete(Event)`: the organiser removes the outing (or removes me from it). Applied best effort, only from its own actor. */
export function onDeleteEvent(db: Db, actorUrl: string, objectUrl: string | null): void {
  const actor = getRemoteActor(db, actorUrl);
  if (!actor || !objectUrl) return;
  db.delete(remoteOuting).where(and(eq(remoteOuting.objectUrl, objectUrl), eq(remoteOuting.remoteActorId, actor.id))).run();
}

/** `Accept` / `Reject(Join)` from the organiser: the state of my answer (accepted, or refused with its reason). */
export function onJoinResult(db: Db, actorUrl: string, joinUrlStr: string | null, accepted: boolean, reason: string | null): boolean {
  const actor = getRemoteActor(db, actorUrl);
  const jid = localJoinId(joinUrlStr);
  if (!actor || !jid) return false;
  const row = db.select({ r: remoteResponse }).from(remoteResponse).innerJoin(remoteOuting, eq(remoteOuting.id, remoteResponse.remoteOutingId))
    .where(and(eq(remoteResponse.joinId, jid), eq(remoteOuting.remoteActorId, actor.id))).get();
  if (!row) return false;
  const r = reason === 'full' || reason === 'closed' || reason === 'forbidden' ? reason : null;
  // The claim served its purpose once the organiser accepted (#1823).
  db.update(remoteResponse).set({ state: accepted ? 'accepted' : 'rejected', reason: accepted ? null : r, ...(accepted ? { claimUrl: null } : {}), updatedAt: new Date() })
    .where(and(eq(remoteResponse.remoteOutingId, row.r.remoteOutingId), eq(remoteResponse.userId, row.r.userId))).run();
  return true;
}

const GRACE_MS = 6 * 3600_000;

export type RemoteOutingView = {
  id: string; title: string; description: string | null; startsAt: Date; lat: number; lon: number; label: string | null;
  level: OutingRow['level']; ebike: OutingRow['ebike']; status: OutingRow['status']; visibility: OutingRow['visibility'];
  maxParticipants: number | null; yesCount: number; spotsLeft: number | null; closed: boolean; track: TrackSnapshot | null;
  organizer: { actorId: string; name: string; handle: string; domain: string; profileUrl: string };
  /** Guest (answer expected) / my answer / state on the organiser's server. */
  /** I (local account) co-organise it (#1976): edit, cancel, share. */
  coorganizer: boolean;
  invited: boolean; answer: 'pending' | 'yes' | 'maybe' | 'no'; state: 'none' | 'sent' | 'accepted' | 'rejected'; reason: string | null;
};

/** Visible to this account: public; otherwise I have an answer row (guest) or (friends) I am a friend of the organiser. */
export function listRemoteOutings(db: Db, userId: string, opts: { id?: string; now?: Date } = {}): RemoteOutingView[] {
  const now = opts.now ?? new Date();
  const friends = new Set(remoteFriendActorIds(db, userId));
  const blocked = new Set(db.select({ id: remoteActorBlock.remoteActorId }).from(remoteActorBlock).where(eq(remoteActorBlock.userId, userId)).all().map((b) => b.id));
  const mine = new Map(db.select().from(remoteResponse).where(eq(remoteResponse.userId, userId)).all().map((r) => [r.remoteOutingId, r]));
  const rows = db.select({ o: remoteOuting, a: remoteActor }).from(remoteOuting).innerJoin(remoteActor, eq(remoteActor.id, remoteOuting.remoteActorId))
    .where(opts.id ? eq(remoteOuting.id, opts.id) : undefined).orderBy(desc(remoteOuting.startsAt)).all();
  return rows
    .filter(({ o }) => !blocked.has(o.remoteActorId))
    .filter(({ o }) => o.visibility === 'public' || mine.has(o.id) || o.coorgUserId === userId || (o.visibility === 'friends' && friends.has(o.remoteActorId)))
    .map(({ o, a }): RemoteOutingView => {
      const r = mine.get(o.id);
      return {
        id: o.id, title: o.title, description: o.description, startsAt: o.startsAt, lat: o.meetingLat, lon: o.meetingLon, label: o.meetingLabel,
        level: o.level, ebike: o.ebike, status: o.status, visibility: o.visibility, maxParticipants: o.maxParticipants, yesCount: o.yesCount,
        spotsLeft: o.maxParticipants == null ? null : Math.max(0, o.maxParticipants - o.yesCount),
        closed: isClosed(o, now), track: o.track,
        organizer: { actorId: a.id, name: a.displayName || a.handle, handle: a.handle, domain: a.domain, profileUrl: a.actorUrl },
        coorganizer: o.coorgUserId === userId, invited: !!r, answer: r?.answer ?? 'pending', state: r?.state ?? 'none', reason: r?.reason ?? null,
      };
    })
    .filter((v) => opts.id || v.startsAt.getTime() + GRACE_MS >= now.getTime())
    .sort((x, y) => (opts.id ? 0 : x.startsAt.getTime() - y.startsAt.getTime()));
}

export type RespondRemoteResult = { ok: true } | { ok: false; error: 'not_found' | 'closed' | 'invalid' | 'federationOff' };

/** My "I'm in" / "maybe" / "no" to an outing on another server: stored then sent to the organiser, who decides (seats, closing). */
export async function respondRemote(
  db: Db, userId: string, remoteOutingId: string, answer: unknown, deps: OutingFedDeps = defaultOutingDeps, now = new Date(),
): Promise<RespondRemoteResult> {
  if (answer !== 'yes' && answer !== 'maybe' && answer !== 'no') return { ok: false, error: 'invalid' };
  const v = listRemoteOutings(db, userId, { id: remoteOutingId, now })[0];
  const handle = getHandle(db, userId).handle;
  if (!v) return { ok: false, error: 'not_found' };
  if (v.closed) return { ok: false, error: 'closed' };
  if (!federationEnabled() || !handle) return { ok: false, error: 'federationOff' };
  const row = db.select({ o: remoteOuting, a: remoteActor }).from(remoteOuting).innerJoin(remoteActor, eq(remoteActor.id, remoteOuting.remoteActorId)).where(eq(remoteOuting.id, remoteOutingId)).get()!;
  const joinId = randomUUID();
  db.insert(remoteResponse).values({ remoteOutingId, userId, answer, state: 'sent', joinId, updatedAt: now })
    .onConflictDoUpdate({ target: [remoteResponse.remoteOutingId, remoteResponse.userId], set: { answer, state: 'sent', reason: null, joinId, updatedAt: now } }).run();
  const claimUrl = db.select({ c: remoteResponse.claimUrl }).from(remoteResponse).where(and(eq(remoteResponse.remoteOutingId, remoteOutingId), eq(remoteResponse.userId, userId))).get()?.c;
  await send(db, deps, handle, row.a, { t: 'join', joinId, objectUrl: row.o.objectUrl, answer, ...(claimUrl ? { claimUrl } : {}) });
  return { ok: true };
}

export type CoorgActionResult = { ok: true } | { ok: false; error: 'not_found' | 'forbidden' | 'closed' | 'invalid' | 'federationOff' };
export type CoorgEdit = { title?: unknown; description?: unknown; startsAt?: unknown; label?: unknown; level?: unknown; ebike?: unknown; maxParticipants?: unknown };

/** The outing I co-organise (#1976) with its organiser's actor; the checks are the ones the organiser's server repeats (#1972). */
function coorgTarget(db: Db, userId: string, remoteOutingId: string, now: Date):
  { row: { o: typeof remoteOuting.$inferSelect; a: ActorRow }; handle: string } | { fail: CoorgActionResult } {
  const row = db.select({ o: remoteOuting, a: remoteActor }).from(remoteOuting).innerJoin(remoteActor, eq(remoteActor.id, remoteOuting.remoteActorId)).where(eq(remoteOuting.id, remoteOutingId)).get();
  if (!row) return { fail: { ok: false, error: 'not_found' } };
  if (row.o.coorgUserId !== userId) return { fail: { ok: false, error: 'forbidden' } };
  const handle = getHandle(db, userId).handle;
  if (!federationEnabled() || !handle) return { fail: { ok: false, error: 'federationOff' } };
  if (row.o.status !== 'planned' || row.o.startsAt.getTime() + GRACE_MS < now.getTime()) return { fail: { ok: false, error: 'closed' } };
  return { row, handle };
}

/**
 * Edit of an outing I co-organise (#1976): signed `Update(Event)` attributed to **my** actor, sent to the organiser's server, which
 * checks I am a co-organiser, applies it and re-publishes as the organiser. The local copy follows at once (and again on the organiser's `Update`).
 */
export async function coorganizerEdit(db: Db, userId: string, remoteOutingId: string, input: CoorgEdit, deps: OutingFedDeps = defaultOutingDeps, now = new Date()): Promise<CoorgActionResult> {
  const t = coorgTarget(db, userId, remoteOutingId, now);
  if ('fail' in t) return t.fail;
  const { o, a } = t.row;
  const title = typeof input.title === 'string' ? input.title.trim() : o.title;
  const startsAt = typeof input.startsAt === 'string' ? new Date(input.startsAt) : o.startsAt;
  const description = input.description === undefined ? o.description : typeof input.description === 'string' ? input.description.trim().slice(0, 2000) || null : null;
  const label = input.label === undefined ? o.meetingLabel : typeof input.label === 'string' ? input.label.trim().slice(0, 120) || null : null;
  const level = input.level === undefined ? o.level : input.level;
  const ebike = input.ebike === undefined ? o.ebike : input.ebike;
  const max = input.maxParticipants === undefined ? o.maxParticipants : input.maxParticipants;
  if (!title || title.length > 120 || !Number.isFinite(startsAt.getTime())
    || !(OUTING_LEVELS as readonly string[]).includes(level as string) || !(OUTING_EBIKE as readonly string[]).includes(ebike as string)
    || (max !== null && (typeof max !== 'number' || !Number.isInteger(max) || max < 1 || max > 500))) return { ok: false, error: 'invalid' };
  const next = { title, description, startsAt, meetingLabel: label, level: level as OutingRow['level'], ebike: ebike as OutingRow['ebike'], maxParticipants: max as number | null };
  db.update(remoteOuting).set({ ...next, updatedAt: now }).where(eq(remoteOuting.id, o.id)).run();
  const data: EventData = {
    objectUrl: o.objectUrl, actorUrl: `${publicOrigin()}/ap/users/${t.handle}`, title, description, startsAt, lat: o.meetingLat, lon: o.meetingLon, label,
    ext: { v: 1, level: next.level, ebike: next.ebike, visibility: o.visibility, maxParticipants: max as number | null, yesCount: o.yesCount, status: 'planned', track: null },
  };
  await send(db, deps, t.handle, a, { t: 'event', verb: 'Update', data, addressing: 'invite' });
  return { ok: true };
}

/** Cancellation of an outing I co-organise (#1976): signed `Delete(Event)` to the organiser's server (= cancellation, the outing is never erased there). */
export async function coorganizerCancel(db: Db, userId: string, remoteOutingId: string, deps: OutingFedDeps = defaultOutingDeps, now = new Date()): Promise<CoorgActionResult> {
  const t = coorgTarget(db, userId, remoteOutingId, now);
  if ('fail' in t) return t.fail;
  db.update(remoteOuting).set({ status: 'cancelled', updatedAt: now }).where(eq(remoteOuting.id, t.row.o.id)).run();
  await send(db, deps, t.handle, t.row.a, { t: 'delete', objectUrl: t.row.o.objectUrl });
  return { ok: true };
}

export type ReportResult = { ok: true } | { ok: false; error: 'not_found' | 'invalid' };

/**
 * Report an outing from another server (#1477): copy for the local admin (once per account and per outing) then `Flag` to the origin
 * server (the organiser and the object). The reason is optional, 500 characters at most.
 */
export async function reportRemoteOuting(
  db: Db, userId: string, remoteOutingId: string, reason: unknown, deps: OutingFedDeps = defaultOutingDeps,
): Promise<ReportResult> {
  if (reason != null && typeof reason !== 'string') return { ok: false, error: 'invalid' };
  const v = listRemoteOutings(db, userId, { id: remoteOutingId })[0];
  const row = v && db.select({ o: remoteOuting, a: remoteActor }).from(remoteOuting).innerJoin(remoteActor, eq(remoteActor.id, remoteOuting.remoteActorId)).where(eq(remoteOuting.id, remoteOutingId)).get();
  if (!v || !row) return { ok: false, error: 'not_found' };
  const text = reason?.trim().slice(0, 500) || null;
  const inserted = db.insert(federationReport).values({ reporterId: userId, objectUrl: row.o.objectUrl, domain: row.a.domain, title: row.o.title, reason: text }).onConflictDoNothing().run().changes;
  const handle = getHandle(db, userId).handle;
  if (inserted && handle) await send(db, deps, handle, row.a, { t: 'flag', objectUrl: row.o.objectUrl, reason: text });
  return { ok: true };
}

// ───────────────────────── Envoi Fedify ─────────────────────────

/** Delivery through the Fedify queue (retries over ~48 h). Addressing: see the file header. */
export const deliverOutingWithFedify: OutingDeliver = async (handle, to, msg) => {
  const ctx = getFederation().createContext(new URL(publicOrigin()), undefined);
  const me = ctx.getActorUri(handle);
  const target = new URL(to.actorUrl);
  const recipient = { id: target, inboxId: new URL(to.inboxUrl), endpoints: to.sharedInboxUrl ? { sharedInbox: new URL(to.sharedInboxUrl) } : null };
  const aid = (kind: string) => new URL(`${publicOrigin()}/ap/${kind}/${randomUUID()}`);
  let activity;
  if (msg.t === 'event') {
    const addr = msg.addressing === 'public' ? { to: [PUBLIC_COLLECTION], cc: [ctx.getFollowersUri(handle)] }
      : msg.addressing === 'friends' ? { to: [new URL(friendsCollectionUrl(handle))] }
      : { to: [target] }; // invitation only: this delivery's single guest, never the list of the others
    const C = msg.verb === 'Create' ? Create : Update;
    activity = new C({ id: aid(msg.verb.toLowerCase()), actor: me, object: buildEvent(msg.data, addr), tos: addr.to, ccs: addr.cc ?? [] });
  } else if (msg.t === 'delete') {
    activity = new Delete({ id: aid('delete'), actor: me, object: new Tombstone({ id: new URL(msg.objectUrl) }), tos: [target] });
  } else if (msg.t === 'flag') {
    activity = new Flag({ id: aid('flag'), actor: me, objects: [target, new URL(msg.objectUrl)], content: msg.reason, tos: [target] });
  } else if (msg.t === 'join') {
    const C = msg.answer === 'yes' ? Join : msg.answer === 'maybe' ? TentativeAccept : Leave;
    activity = new C({ id: new URL(joinUrl(msg.joinId)), actor: me, object: new URL(msg.objectUrl), instruments: msg.claimUrl ? [new URL(msg.claimUrl)] : [], tos: [target], attachments: await dupIdAttachmentsForHandle(handle, to.actorUrl) });
  } else {
    const C = msg.accepted ? Accept : Reject;
    activity = new C({
      id: aid(msg.accepted ? 'accept' : 'reject'), actor: me, object: new Join({ id: new URL(msg.joinUrl), actor: target }),
      summary: msg.reason ?? null, tos: [target],
    });
  }
  await ctx.sendActivity({ identifier: handle }, recipient, activity);
};

export const defaultOutingDeps: OutingFedDeps = { deliver: deliverOutingWithFedify };
