import { createHash } from 'node:crypto';
import { createWriteStream, mkdirSync, renameSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import sharp from 'sharp';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { signRequest } from '@fedify/fedify';
import type { Db } from '@/db';
import {
  accountImport, accountImportItem, DIFFICULTIES, INVITATION_STATUS, invitation, OUTING_EBIKE, OUTING_LEVELS, outing, outingPhoto, outingVideo, track,
} from '@/db/schema';
import { upsertTrack } from '@/lib/tracks/upsert';
import type { NormalizedTrack } from '@/lib/tracks/types';
import { geometrySnapshot, insertSoloOuting } from '@/lib/outings/solo';
import { mediaDir, PHOTO_FULL_PX, PHOTO_MAX_BYTES, PHOTO_THUMB_PX } from '@/lib/outings/photos';
import { VIDEO_MAX_BYTES, videoFile } from '@/lib/outings/videos';
import { ffmpegPath, run } from '@/lib/media/ffmpeg';
import { thumbArgs } from '@/lib/media/video-args';
import type { RideStats } from '@/lib/outings/ride';
import { listAliases } from './alias';
import { acceptPendingExpected, addExpectedFollow, purgeExpectedFollows } from './friends';
import { federationEnabled, publicOrigin } from './config';
import { getHandle } from './handle';
import { getFederation } from './index';
import { defaultJoinLinkDeps, privateHost, resolveJoinTarget, type JoinLinkDeps } from './join-link';
import { isDomainBlocked } from './moderation';
import { readBounded } from './nodeinfo';
import { fetchActorFresh, type FreshActor } from './move-receive';
import { sanitizeGeometry } from './outings';

/**
 * Import on the main account (#1974, epic #1887, docs/account-merge.md §4.3): pulls the export of the old account (#1971) and
 * recreates its **tracks** (same visibility, new slugs), its **ridden tracks** (solo history outings), its **past outings**
 * (#1977: the ride's history outing gets the outing's details, participants by first name), the **photos and videos** of every
 * participant of those outings (files copied, videos never converted again) and re-sends its **answers** to upcoming remote
 * outings from the main account. One job per (main account, old actor): run in the background, **resumable** (`progress.<collection>.next`
 * = next page to read), **idempotent** (`account_import_item`: an item already imported is never created twice), refuses cleanly
 * when the disk is too small. Every read is a signed GET on the old actor's own origin; items are validated like uploads.
 */
/** Order matters: rides before outings (an outing enriches its ride's history entry), outings before media (media need their outing). */
export const IMPORT_COLLECTIONS = ['tracks', 'rides', 'outings', 'media', 'friends', 'responses'] as const;
export type ImportCollection = (typeof IMPORT_COLLECTIONS)[number];
/** Margin on the announced size before starting (docs §4.3). */
export const DISK_MARGIN = 1.1;
const PAGE_MAX_BYTES = 3_000_000;
const MAX_RETRIES = 3;

export type Counters = { total: number; done: number; skipped: number; failed: number; next: string | null; finished: boolean };
export type ImportRow = typeof accountImport.$inferSelect;

/** Signed GET: `status` 0 = unreachable, `json` = parsed body (null if not JSON / too large). */
export type ExportGet = (handle: string, url: string) => Promise<{ status: number; retryAfter?: number; json: unknown }>;
/** Signed GET of a media file streamed to `dest` (at most `maxBytes`, else status 413 and nothing kept). */
export type ExportDownload = (handle: string, url: string, dest: string, maxBytes: number) => Promise<{ status: number; retryAfter?: number }>;
export type ImportDeps = {
  get: ExportGet;
  download?: ExportDownload;
  /** Re-sending an answer to a remote outing (`resolveJoinTarget`), injected by tests. */
  join?: JoinLinkDeps;
  fetchActor: (url: string) => Promise<FreshActor | null>;
  freeBytes: () => number;
  sleep: (ms: number) => Promise<void>;
  now: () => Date;
};

export const defaultImportDeps = (): ImportDeps => ({
  get: getWithFedify, download: downloadWithFedify, join: defaultJoinLinkDeps, fetchActor: fetchActorFresh, freeBytes: freeDiskBytes, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), now: () => new Date(),
});

export function freeDiskBytes(): number {
  try {
    const s = statfsSync(dirname(process.env.DATABASE_URL || './data/singletrack.db'));
    return s.bavail * s.bsize;
  } catch { return Number.MAX_SAFE_INTEGER; }
}

/** Signed GET (the main account's key), no redirect, 20 s, bounded size. */
export const getWithFedify: ExportGet = async (handle, url) => {
  const ctx = getFederation().createContext(new URL(publicOrigin()), undefined);
  const [pair] = await ctx.getActorKeyPairs(handle);
  if (!pair) return { status: 0, json: null };
  const req = await signRequest(new Request(url, { headers: { accept: 'application/json' } }), pair.privateKey, pair.keyId);
  const res = await fetch(req, { redirect: 'error', signal: AbortSignal.timeout(20_000) }).catch(() => null);
  if (!res) return { status: 0, json: null };
  const retryAfter = Number(res.headers.get('retry-after') ?? '') || undefined;
  if (!res.ok) { await res.body?.cancel().catch(() => {}); return { status: res.status, retryAfter, json: null }; }
  const text = await readBounded(res, PAGE_MAX_BYTES);
  try { return { status: res.status, json: text ? JSON.parse(text) : null }; } catch { return { status: res.status, json: null }; }
};

/** Signed GET of a file (the main account's key), no redirect, 10 min, streamed to disk with a size cap. */
export const downloadWithFedify: ExportDownload = async (handle, url, dest, maxBytes) => {
  const ctx = getFederation().createContext(new URL(publicOrigin()), undefined);
  const [pair] = await ctx.getActorKeyPairs(handle);
  if (!pair) return { status: 0 };
  const req = await signRequest(new Request(url), pair.privateKey, pair.keyId);
  const res = await fetch(req, { redirect: 'error', signal: AbortSignal.timeout(600_000) }).catch(() => null);
  if (!res) return { status: 0 };
  const retryAfter = Number(res.headers.get('retry-after') ?? '') || undefined;
  if (!res.ok || !res.body) { await res.body?.cancel().catch(() => {}); return { status: res.status, retryAfter }; }
  if (Number(res.headers.get('content-length') ?? 0) > maxBytes) { await res.body.cancel().catch(() => {}); return { status: 413 }; }
  let n = 0;
  const cap = new Transform({ transform(chunk: Buffer, _e, cb) { n += chunk.length; cb(n > maxBytes ? new Error('tooLarge') : null, chunk); } });
  try {
    await pipeline(Readable.fromWeb(res.body as import('node:stream/web').ReadableStream), cap, createWriteStream(dest));
    return { status: res.status };
  } catch (e) {
    rmSync(dest, { force: true });
    return { status: e instanceof Error && e.message === 'tooLarge' ? 413 : 0 };
  }
};

// ───────────────────────── Start / state ─────────────────────────

/** Export URL of an old actor (`https://old/ap/users/<handle>` ⇒ `https://old/ap/export/<handle>`), null if not that shape. */
export function exportUrlOf(actorUrl: string): string | null {
  try {
    const u = new URL(actorUrl);
    const m = /^\/ap\/users\/([^/]+)$/.exec(u.pathname);
    if (!m) return null;
    const dev = process.env.FEDERATION_DEV_HTTP === '1';
    if (u.protocol !== 'https:' && !(dev && u.protocol === 'http:')) return null;
    if (!dev && privateHost(u.hostname)) return null;
    return `${u.origin}/ap/export/${m[1]}`;
  } catch { return null; }
}

export type ImportView = {
  id: string; source: string; status: ImportRow['status']; error: string | null; collections: Record<string, Counters>;
  startedAt: string; finishedAt: string | null;
};

const view = (r: ImportRow): ImportView => {
  let source = r.sourceActorUrl;
  try { const u = new URL(r.sourceActorUrl); source = `${decodeURIComponent(u.pathname.split('/').pop() ?? '')}@${u.host}`; } catch { /* keep the URL */ }
  return { id: r.id, source, status: r.status, error: r.error, collections: r.progress, startedAt: r.createdAt.toISOString(), finishedAt: r.finishedAt?.toISOString() ?? null };
};

/** Imports of the account (progress page) and whether an import may be started (an alias is declared). */
export function importState(db: Db, userId: string): { canStart: boolean; imports: ImportView[] } {
  const rows = db.select().from(accountImport).where(eq(accountImport.userId, userId)).orderBy(accountImport.createdAt).all();
  return { canStart: federationEnabled() && listAliases(db, userId).length > 0, imports: rows.map(view) };
}

export type StartResult = { ok: true; id: string } | { ok: false; error: string };

/**
 * Starts (or resumes / re-runs) the import from the old account declared as an alias, **only if** that account really moved to
 * this one (fresh read of its actor: `movedTo` = my actor). A re-run keeps the same job and its items: nothing is imported twice.
 */
export async function startImport(db: Db, userId: string, deps: ImportDeps = defaultImportDeps(), aliasActorUrl?: string): Promise<StartResult> {
  if (!federationEnabled()) return { ok: false, error: 'federationOff' };
  const handle = getHandle(db, userId).handle;
  if (!handle) return { ok: false, error: 'importNotMoved' };
  const me = `${publicOrigin()}/ap/users/${handle}`;
  const aliases = listAliases(db, userId).filter((a) => !aliasActorUrl || a.actorUrl === aliasActorUrl);
  if (!aliases.length) return { ok: false, error: 'importNoAlias' };
  let source: { actorUrl: string; exportUrl: string } | null = null;
  for (const a of aliases) {
    const ex = exportUrlOf(a.actorUrl);
    if (!ex || isDomainBlocked(db, new URL(a.actorUrl).host)) continue;
    const doc = await deps.fetchActor(a.actorUrl);
    if (doc && doc.id === a.actorUrl && doc.movedTo === me) { source = { actorUrl: a.actorUrl, exportUrl: ex }; break; }
  }
  if (!source) return { ok: false, error: 'importNotMoved' };
  const live = db.select().from(accountImport).where(and(eq(accountImport.userId, userId), eq(accountImport.sourceActorUrl, source.actorUrl))).get();
  if (live && (live.status === 'pending' || live.status === 'running')) return { ok: true, id: live.id };
  const id = live
    ? (db.update(accountImport).set({ status: 'pending', error: null, finishedAt: null, progress: resetCursors(live.progress) }).where(eq(accountImport.id, live.id)).run(), live.id)
    : db.insert(accountImport).values({ userId, sourceActorUrl: source.actorUrl, exportUrl: source.exportUrl, createdAt: deps.now() }).returning({ id: accountImport.id }).get().id;
  void enqueueImport(db, id, deps);
  return { ok: true, id };
}

/** A re-run reads every collection again from its first page (items already imported are skipped). */
const resetCursors = (p: ImportRow['progress']): ImportRow['progress'] =>
  Object.fromEntries(Object.entries(p).map(([k, c]) => [k, { ...c, next: null, finished: false, skipped: 0, failed: 0 }]));

// ───────────────────────── Queue ─────────────────────────

type G = typeof globalThis & { __singletrackImportChain?: Promise<unknown> };

/** One import at a time on this server, outside the request. */
export function enqueueImport(db: Db, id: string, deps: ImportDeps = defaultImportDeps()): Promise<void> {
  const g = globalThis as G;
  const run = (g.__singletrackImportChain ?? Promise.resolve()).then(() => runImport(db, id, deps)).catch((e) => console.warn('[import]', e instanceof Error ? e.message : e));
  g.__singletrackImportChain = run;
  return run as Promise<void>;
}

/** Start-up: an import interrupted by a restart (`pending` / `running`) is queued again and resumes at its saved page. */
export function resumePendingImports(db: Db): number {
  const rows = db.select({ id: accountImport.id }).from(accountImport).where(inArray(accountImport.status, ['pending', 'running'])).orderBy(accountImport.createdAt).all();
  for (const r of rows) void enqueueImport(db, r.id);
  return rows.length;
}

// ───────────────────────── Job ─────────────────────────

const empty = (): Counters => ({ total: 0, done: 0, skipped: 0, failed: 0, next: null, finished: false });
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

class Stop extends Error {}

function save(db: Db, id: string, progress: ImportRow['progress'], now: Date) {
  db.update(accountImport).set({ progress, heartbeatAt: now }).where(eq(accountImport.id, id)).run();
}
function fail(db: Db, id: string, error: string, now: Date): never {
  db.update(accountImport).set({ status: 'failed', error, finishedAt: now, heartbeatAt: now }).where(eq(accountImport.id, id)).run();
  throw new Stop(error);
}

/** One GET with retries on 429 (`Retry-After`) and network errors; a definitive error ends the job (`failed`, resumable). */
async function getJson(db: Db, row: ImportRow, handle: string, url: string, deps: ImportDeps): Promise<Record<string, unknown>> {
  if (new URL(url).origin !== new URL(row.exportUrl).origin || !url.startsWith(row.exportUrl)) fail(db, row.id, 'importBadPage', deps.now());
  for (let attempt = 0; ; attempt++) {
    const r = await deps.get(handle, url);
    if (r.status === 200 && r.json && typeof r.json === 'object') return r.json as Record<string, unknown>;
    if (r.status === 403 || r.status === 404) fail(db, row.id, 'importNotMoved', deps.now());
    if (r.status === 410) fail(db, row.id, 'importClosed', deps.now());
    if (r.status === 200) fail(db, row.id, 'importBadPage', deps.now());
    if (attempt >= MAX_RETRIES) fail(db, row.id, 'importUnreachable', deps.now());
    await deps.sleep(r.status === 429 ? Math.min((r.retryAfter ?? 60) * 1000, 120_000) : 2000 * 2 ** attempt);
  }
}

/** Runs (or resumes) an import to its end. Never throws: the outcome is in the row. */
export async function runImport(db: Db, id: string, deps: ImportDeps = defaultImportDeps()): Promise<void> {
  const row = db.select().from(accountImport).where(eq(accountImport.id, id)).get();
  if (!row || row.status === 'done') return;
  try {
    const handle = getHandle(db, row.userId).handle;
    if (!handle || !federationEnabled()) fail(db, id, 'federationOff', deps.now());
    db.update(accountImport).set({ status: 'running', error: null, heartbeatAt: deps.now() }).where(eq(accountImport.id, id)).run();
    purgeExpectedFollows(db, deps.now());
    const progress: ImportRow['progress'] = { ...row.progress };

    // Manifest: totals, and the disk check (announced JSON size + 10 %) before anything is written.
    const manifest = await getJson(db, row, handle!, row.exportUrl, deps);
    const cols = (manifest.collections ?? {}) as Record<string, { count?: unknown; bytes?: unknown; first?: unknown }>;
    let bytes = 0;
    for (const c of IMPORT_COLLECTIONS) {
      progress[c] = { ...empty(), ...progress[c], total: num(cols[c]?.count) };
      bytes += num(cols[c]?.bytes) + num((cols[c] as { fileBytes?: unknown } | undefined)?.fileBytes);
    }
    if (deps.freeBytes() < bytes * DISK_MARGIN) fail(db, id, 'importNoSpace', deps.now());
    save(db, id, progress, deps.now());

    for (const c of IMPORT_COLLECTIONS) {
      const p = progress[c];
      if (p.finished) continue;
      let url: string | null = p.next ?? (typeof cols[c]?.first === 'string' ? (cols[c].first as string) : `${row.exportUrl}/${c}`);
      while (url) {
        const page = await getJson(db, row, handle!, url, deps);
        const items = Array.isArray(page.items) ? (page.items as unknown[]) : [];
        for (const it of items) {
          const r = await importItem(db, row, c, it, handle!, deps);
          p[r]++;
        }
        const next = typeof page.next === 'string' ? page.next : null;
        if (next && next === url) fail(db, id, 'importBadPage', deps.now());
        url = next;
        p.next = next;
        p.finished = !next;
        save(db, id, progress, deps.now());
      }
    }
    db.update(accountImport).set({ status: 'done', error: null, finishedAt: deps.now(), heartbeatAt: deps.now() }).where(eq(accountImport.id, id)).run();
  } catch (e) {
    if (e instanceof Stop) return;
    console.warn('[import]', e instanceof Error ? e.message : e);
    db.update(accountImport).set({ status: 'failed', error: 'importFailed', finishedAt: deps.now() }).where(eq(accountImport.id, id)).run();
  }
}

// ───────────────────────── Items ─────────────────────────

const str = (v: unknown, max: number): string | null => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
const oneOf = <T extends string>(list: readonly T[], v: unknown): T | null => list.find((x) => x === v) ?? null;
const date = (v: unknown): Date | null => { const d = typeof v === 'string' ? new Date(v) : null; return d && !Number.isNaN(d.getTime()) ? d : null; };

/** Deterministic UUID of an imported ride: the solo outing's `client_id`, a second guard against duplicates. */
const clientIdOf = (importId: string, sourceId: string) => {
  const h = createHash('sha256').update(`${importId}:${sourceId}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

type Outcome = 'done' | 'skipped' | 'failed';

const KIND: Record<ImportCollection, string> = { tracks: 'track', rides: 'ride', outings: 'outing', media: 'media', friends: 'friend', responses: 'response' };

/** Local id recorded for an imported item, or null. */
const itemLocal = (db: Db, importId: string, kind: string, sourceId: string) =>
  db.select({ localId: accountImportItem.localId }).from(accountImportItem)
    .where(and(eq(accountImportItem.importId, importId), eq(accountImportItem.kind, kind), eq(accountImportItem.sourceId, sourceId))).get()?.localId ?? null;
const record = (db: Db, importId: string, kind: string, sourceId: string, localId: string) =>
  db.insert(accountImportItem).values({ importId, kind, sourceId, localId }).onConflictDoNothing().run();

async function importItem(db: Db, row: ImportRow, c: ImportCollection, raw: unknown, handle: string, deps: ImportDeps): Promise<Outcome> {
  const it = raw as Record<string, unknown> | null;
  const sourceId = it && typeof it.id === 'string' && it.id.length <= 100 ? it.id : null;
  if (!it || !sourceId) return 'failed';
  const kind = KIND[c];
  const prior = itemLocal(db, row.id, kind, sourceId);
  if (prior) {
    if (c === 'rides') linkRideOuting(db, row, it, prior); // rides imported before #1977 get their outing link now
    return 'skipped';
  }
  try {
    const localId = c === 'tracks' ? await importTrack(db, row, it, sourceId)
      : c === 'rides' ? importRide(db, row, it, sourceId)
      : c === 'outings' ? importOuting(db, row, it, sourceId)
      : c === 'media' ? await importMedia(db, row, it, sourceId, handle, deps)
      : c === 'responses' ? await importResponse(db, row, it, deps)
      : await importFriend(db, row, it);
    if (!localId) return 'failed';
    record(db, row.id, kind, sourceId, localId);
    if (c === 'rides') linkRideOuting(db, row, it, localId);
    return 'done';
  } catch (e) {
    if (e instanceof Stop) throw e;
    console.warn('[import] item', c, sourceId, e instanceof Error ? e.message : e);
    return 'failed';
  }
}

/**
 * Ride ⇒ outing link (#1977): the ride's history outing (`local` = its slug) is the one the outing of the same old id will
 * enrich, so a past outing with my ride is one entry, not two. Item kind `rideOuting`, source id = the old outing's id.
 */
function linkRideOuting(db: Db, row: ImportRow, it: Record<string, unknown>, slug: string) {
  if (typeof it.outing === 'string' && it.outing.length <= 100) record(db, row.id, 'rideOuting', it.outing, slug);
}

/** Local outing id of an old outing: imported as such, or as its ride's history entry. */
function localOutingOf(db: Db, row: ImportRow, sourceOutingId: string): string | null {
  const id = itemLocal(db, row.id, 'outing', sourceOutingId);
  if (id) return id;
  const slug = itemLocal(db, row.id, 'rideOuting', sourceOutingId);
  return slug ? db.select({ id: outing.id }).from(outing).where(and(eq(outing.slug, slug), eq(outing.createdBy, row.userId))).get()?.id ?? null : null;
}

/**
 * A friend of the old account (#1975): its exact actor URL becomes an `expected_follow` (90 days), so its `Follow` to this
 * account is accepted without action. A `Follow` that arrived before the import is accepted now. Only https actors, never the
 * old account itself nor this one.
 */
async function importFriend(db: Db, row: ImportRow, it: Record<string, unknown>): Promise<string | null> {
  let url: URL;
  try { url = new URL(String(it.actor)); } catch { return null; }
  if (url.protocol !== 'https:' && process.env.FEDERATION_DEV_HTTP !== '1') return null;
  if (url.href === row.sourceActorUrl || isDomainBlocked(db, url.host)) return null;
  addExpectedFollow(db, row.userId, url.href, row.sourceActorUrl, new Date());
  await acceptPendingExpected(db, row.userId, url.href);
  return url.href;
}

async function importTrack(db: Db, row: ImportRow, it: Record<string, unknown>, sourceId: string): Promise<string | null> {
  const geometry = sanitizeGeometry(it.geometry);
  const name = str(it.name, 200);
  if (!geometry || !name) return null;
  // A crash between the insert and the item row must not duplicate the track on resume.
  const done = db.select({ id: track.id }).from(track).where(and(eq(track.createdBy, row.userId),
    sql`json_extract(${track.raw}, '$.previousId') = ${sourceId}`, sql`json_extract(${track.raw}, '$.importedFrom') = ${row.sourceActorUrl}`)).get();
  if (done) return done.id;
  const t: NormalizedTrack = {
    source: oneOf(['gpx', 'manual', 'edited'] as const, it.source) ?? 'gpx',
    externalId: null,
    name,
    description: str(it.description, 5000),
    author: str(it.author, 120),
    license: str(it.license, 200),
    attribution: str(it.attribution, 300),
    difficulty: oneOf(DIFFICULTIES, it.difficulty),
    geometry: geometry as NormalizedTrack['geometry'],
    createdBy: row.userId,
    status: oneOf(['draft', 'published'] as const, it.status) ?? 'published',
    // Same visibility as before; anything unknown stays private.
    visibility: oneOf(['public', 'friends', 'private'] as const, it.visibility) ?? 'private',
    raw: { importedFrom: row.sourceActorUrl, previousId: sourceId },
  };
  // Elevation is kept as exported (no IGN call per track); times of the original are kept.
  const r = await upsertTrack(db, t, { enrich: false });
  const created = date(it.createdAt), updated = date(it.updatedAt);
  if (created || updated) db.update(track).set({ ...(created ? { createdAt: created } : {}), ...(updated ? { updatedAt: updated } : {}) }).where(eq(track.id, r.id)).run();
  return r.id;
}

function importRide(db: Db, row: ImportRow, it: Record<string, unknown>, sourceId: string): string | null {
  const geometry = sanitizeGeometry(it.geometry);
  if (!geometry) return null;
  const count = (geometry.type === 'LineString' ? [geometry.coordinates] : geometry.coordinates).reduce((n, l) => n + l.length, 0);
  const times = Array.isArray(it.times) && it.times.length === count && it.times.every((n) => typeof n === 'number' && Number.isFinite(n)) ? (it.times as number[]) : null;
  const opt = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
  const moments = (Array.isArray(it.moments) ? it.moments : []).slice(0, 200).flatMap((m: unknown) => {
    const x = m as Record<string, unknown> | null;
    return x && typeof x.lat === 'number' && typeof x.lon === 'number' && Number.isFinite(x.lat) && Number.isFinite(x.lon)
      ? [{ lat: x.lat, lon: x.lon, at: opt(x.at), name: str(x.name, 200), type: str(x.type, 60) }] : [];
  });
  const stats: RideStats = {
    geometry: geometry as RideStats['geometry'], distanceM: opt(it.distanceM) ?? 0, gainM: opt(it.gainM), movingSec: opt(it.movingSec), elapsedSec: opt(it.elapsedSec), times, moments,
  };
  const startsAt = (times?.[0] != null ? new Date(times[0]) : null) ?? date(it.startsAt) ?? date(it.createdAt) ?? new Date();
  const res = insertSoloOuting(db, row.userId, { stats, title: str(it.title, 120) ?? 'Imported ride', startsAt, clientId: clientIdOf(row.id, sourceId) });
  return res.ok ? res.slug : null;
}

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/**
 * A past outing of the old account (#1977): history entry of the main account (private, `done`, owned by it, nothing sent to
 * anyone). If my ride of that outing was imported, its solo entry gets the outing's details (title, date, meeting point, route,
 * level) and keeps the ride as reference; otherwise a new entry is created. Other participants become invitations carrying only
 * their first name and answer (no email, no account, a random token nobody holds). Remote outings I joined are kept the same way.
 */
function importOuting(db: Db, row: ImportRow, it: Record<string, unknown>, sourceId: string): string | null {
  const title = str(it.title, 120);
  const startsAt = date(it.startsAt);
  if (!title || !startsAt) return null;
  const tr = (it.track && typeof it.track === 'object' ? it.track : null) as Record<string, unknown> | null;
  const geometry = sanitizeGeometry(tr?.geometry);
  const snapshot = geometry ? geometrySnapshot(geometry as RideStats['geometry'], str(tr?.name, 200) ?? title, {
    ...(finite(tr?.distanceM) ? { distanceM: tr.distanceM } : {}), ...(finite(tr?.elevationGainM) ? { elevationGainM: tr.elevationGainM } : {}),
    difficulty: oneOf(DIFFICULTIES, tr?.difficulty), license: str(tr?.license, 200), attribution: str(tr?.attribution, 300), author: str(tr?.author, 120),
  }) : null;
  const m = (it.meeting && typeof it.meeting === 'object' ? it.meeting : {}) as Record<string, unknown>;
  const meeting = finite(m.lat) && finite(m.lon) && Math.abs(m.lat) <= 90 && Math.abs(m.lon) <= 180 ? { meetingLat: m.lat, meetingLon: m.lon } : null;
  const details = {
    title, description: str(it.description, 5000), startsAt, meetingLabel: str(m.label, 200),
    level: oneOf(OUTING_LEVELS, it.level) ?? 'sportif', ebike: oneOf(OUTING_EBIKE, it.ebike) ?? 'yes',
    ...(meeting ?? {}), ...(snapshot ? { trackSnapshot: snapshot } : {}),
  };
  const fromRide = itemLocal(db, row.id, 'rideOuting', sourceId);
  const clientId = clientIdOf(row.id, `outing:${sourceId}`);
  let o = fromRide ? db.select().from(outing).where(and(eq(outing.slug, fromRide), eq(outing.createdBy, row.userId))).get() : undefined;
  if (o) {
    db.update(outing).set({ ...details, updatedAt: new Date() }).where(eq(outing.id, o.id)).run();
  } else {
    o = db.select().from(outing).where(and(eq(outing.createdBy, row.userId), eq(outing.clientId, clientId))).get(); // crash before the item row
    if (!o) {
      if (!snapshot) return null;
      o = db.insert(outing).values({
        trackId: null, meetingLat: snapshot.start[1], meetingLon: snapshot.start[0], ...details, trackSnapshot: snapshot,
        status: 'done', visibility: 'invite', ownerId: row.userId, createdBy: row.userId, clientId,
      }).returning().get();
    }
  }
  // Participants once (a resumed item finds them already there).
  if (!db.select({ id: invitation.id }).from(invitation).where(eq(invitation.outingId, o.id)).get()) {
    const list = Array.isArray(it.participants) ? it.participants.slice(0, 200) : [];
    for (const p of list as Record<string, unknown>[]) {
      const name = p && !p.me ? str(p.name, 60) : null;
      if (!name) continue;
      db.insert(invitation).values({
        outingId: o.id, tokenHash: createHash('sha256').update(crypto.randomUUID() + crypto.randomUUID()).digest('hex'), name,
        status: oneOf(INVITATION_STATUS, p.status) ?? 'pending', origin: 'personal', createdByUserId: row.userId,
      }).run();
    }
  }
  return o.id;
}

/** One media file, with retries on 429 / network errors; 404 = gone on the old server (item failed); 403 / 410 stop the job. */
async function fetchMedia(db: Db, row: ImportRow, handle: string, url: string, dest: string, max: number, deps: ImportDeps): Promise<boolean> {
  const download = deps.download ?? downloadWithFedify;
  for (let attempt = 0; ; attempt++) {
    const r = await download(handle, url, dest, max);
    if (r.status === 200) return true;
    if (r.status === 404 || r.status === 413 || r.status === 416) return false;
    if (r.status === 403) fail(db, row.id, 'importNotMoved', deps.now());
    if (r.status === 410) fail(db, row.id, 'importClosed', deps.now());
    if (attempt >= MAX_RETRIES) fail(db, row.id, 'importUnreachable', deps.now());
    await deps.sleep(r.status === 429 ? Math.min((r.retryAfter ?? 60) * 1000, 120_000) : 2000 * 2 ** attempt);
  }
}

/**
 * A photo or a ready video of an imported outing (#1977), whoever took it (maintainer's decision Q2): file copied as published
 * (photo: JPEG checked by sharp, thumbnail rebuilt; video: the converted MP4 kept as is, only its thumbnail extracted), capture
 * time and position kept for the summary. Mine ⇒ authored by the main account; someone else's ⇒ tied to their participant
 * invitation (same first name) so the gallery names them. Deterministic id: a crash cannot duplicate it.
 */
async function importMedia(db: Db, row: ImportRow, it: Record<string, unknown>, sourceId: string, handle: string, deps: ImportDeps): Promise<string | null> {
  const isPhoto = it.kind === 'photo';
  if (!isPhoto && it.kind !== 'video') return null;
  const outingId = typeof it.outing === 'string' ? localOutingOf(db, row, it.outing) : null;
  const url = typeof it.url === 'string' ? it.url : '';
  if (!outingId || !url.startsWith(`${row.exportUrl}/media/`)) return null;
  const id = clientIdOf(row.id, `media:${sourceId}`);
  const exists = isPhoto
    ? db.select({ id: outingPhoto.id }).from(outingPhoto).where(eq(outingPhoto.id, id)).get()
    : db.select({ id: outingVideo.id }).from(outingVideo).where(eq(outingVideo.id, id)).get();
  if (exists) return id;

  const dir = mediaDir();
  mkdirSync(join(dir, 'tmp'), { recursive: true });
  mkdirSync(join(dir, outingId), { recursive: true });
  const tmp = join(dir, 'tmp', `${id}.import`);
  try {
    if (!(await fetchMedia(db, row, handle, url, tmp, isPhoto ? PHOTO_MAX_BYTES : VIDEO_MAX_BYTES, deps))) return null;
    const pos = (it.pos && typeof it.pos === 'object' ? it.pos : {}) as Record<string, unknown>;
    const geo = finite(pos.lat) && finite(pos.lon) && Math.abs(pos.lat) <= 90 && Math.abs(pos.lon) <= 180 ? { lat: pos.lat, lon: pos.lon } : { lat: null, lon: null };
    const takenAt = finite(it.takenAt) ? Math.round(it.takenAt) : null;
    const author = it.mine === true ? { authorUserId: row.userId, invitationId: null }
      : { authorUserId: null, invitationId: (str(it.author, 60) && db.select({ id: invitation.id }).from(invitation).where(and(eq(invitation.outingId, outingId), eq(invitation.name, str(it.author, 60)!))).get()?.id) || null };
    const createdAt = date(it.createdAt) ?? new Date();
    if (isPhoto) {
      // Published JPEG kept as is (already rotated, sized and stripped by the old server); only checked and thumbnailed.
      const meta = await sharp(tmp, { failOn: 'error' }).metadata().catch(() => null);
      if (!meta || meta.format !== 'jpeg' || !meta.width || !meta.height || meta.width > PHOTO_FULL_PX * 2 || meta.height > PHOTO_FULL_PX * 2) return null;
      const thumb = await sharp(tmp).resize({ width: PHOTO_THUMB_PX, height: PHOTO_THUMB_PX, fit: 'cover' }).jpeg({ quality: 72 }).toBuffer();
      writeFileSync(join(dir, outingId, `${id}.thumb.jpg`), thumb);
      renameSync(tmp, join(dir, outingId, `${id}.jpg`));
      db.insert(outingPhoto).values({ id, outingId, ...author, width: meta.width, height: meta.height, ...geo, takenAt, createdAt }).onConflictDoNothing().run();
    } else {
      const w = finite(it.width) ? Math.round(it.width) : 0, h = finite(it.height) ? Math.round(it.height) : 0;
      const durationMs = finite(it.durationMs) ? Math.round(it.durationMs) : 0;
      if (w <= 0 || h <= 0 || durationMs <= 0) return null;
      const mp4 = videoFile(dir, outingId, id, 'mp4');
      renameSync(tmp, mp4);
      // Already converted on the old server: only the thumbnail is extracted (best effort, the gallery copes without).
      await run(ffmpegPath(), thumbArgs(mp4, videoFile(dir, outingId, id, 'thumb')), { timeoutMs: 60_000 }).catch(() => null);
      db.insert(outingVideo).values({ id, outingId, ...author, status: 'ready', width: w, height: h, durationMs, ...geo, takenAt, createdAt }).onConflictDoNothing().run();
    }
    return id;
  } finally {
    rmSync(tmp, { force: true });
  }
}

/**
 * An answer of the old account to an upcoming remote outing (#1977): sent again by the main account (`resolveJoinTarget`
 * without a claim: the Event is read with the main account's key, cached, then `Join` / `TentativeAccept` / `Leave`). An
 * Event the organiser's server will not show the main account (private outing) counts as failed: the old account's answer
 * stays valid there.
 */
async function importResponse(db: Db, row: ImportRow, it: Record<string, unknown>, deps: ImportDeps): Promise<string | null> {
  const answer = oneOf(['yes', 'maybe', 'no'] as const, it.answer);
  const eventUrl = typeof it.eventUrl === 'string' ? it.eventUrl : null;
  const startsAt = date(it.startsAt);
  if (!answer || !eventUrl || (startsAt && startsAt <= deps.now())) return null;
  const r = await resolveJoinTarget(db, row.userId, eventUrl, null, answer, deps.join ?? defaultJoinLinkDeps);
  return r.ok ? r.id : null;
}
