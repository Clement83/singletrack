import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { openDb, type Db } from '@/db';
import {
  accountAlias, accountImport, accountImportItem, invitation, outing, outingPhoto, outingRide, outingRideMoment, outingVideo, remoteResponse, track, user,
} from '@/db/schema';
import { exportAccess, exportManifest, exportMediaFile, exportPage, isExportCollection } from '@/lib/federation/export';
import { exportUrlOf, importState, runImport, startImport, type ImportDeps } from '@/lib/federation/import';
import type { EventData } from '@/lib/federation/outings';
import { buildRecap } from '@/lib/outings/recap';
import { videoFile } from '@/lib/outings/videos';

// Import on the main account (#1974): tracks + ridden tracks pulled from the export of the old account, resumable, no duplicate.
const OLD = 'https://old.example/ap/users/alice';
const MAIN = 'https://old.example/ap/users/alice'; // same env origin for both sides in this test
const NOW = new Date('2026-12-02T10:00:00Z');
const geom = { type: 'LineString', coordinates: [[0, 0, 10], [0, 0.001, 12], [0, 0.002, 11]] } as never;
let oldDb: Db;
let db: Db;

beforeEach(() => {
  vi.stubEnv('FEDERATION', 'on');
  vi.stubEnv('FEDERATION_KEY_ENC', Buffer.alloc(32, 3).toString('base64'));
  vi.stubEnv('PUBLIC_URL', 'https://old.example');
  vi.stubEnv('BETTER_AUTH_URL', 'https://old.example');
  oldDb = openDb(':memory:').db;
  db = openDb(':memory:').db;
  oldDb.insert(user).values({ id: 'o1', name: 'Alice', email: 'a@old.test', handle: 'alice', movedTo: MAIN, movedAt: new Date('2026-12-01T10:00:00Z') }).run();
  db.insert(user).values({ id: 'm1', name: 'Alice', email: 'a@main.test', handle: 'alice' }).run();
  db.insert(accountAlias).values({ userId: 'm1', actorUrl: OLD, address: 'alice@old.example' }).run();
});
afterEach(() => vi.unstubAllEnvs());

const mkTrack = (n: number, o: Partial<typeof track.$inferInsert> = {}) =>
  oldDb.insert(track).values({ id: `t${String(n).padStart(4, '0')}`, slug: `s-${n}`, source: 'manual', name: `Track ${n}`, geometry: geom, bboxMinLon: 0, bboxMinLat: 0, bboxMaxLon: 0, bboxMaxLat: 1, startLon: 0, startLat: 0, distanceM: 222, createdBy: 'o1', visibility: 'private', ...o }).run();

/** The old server, in process: answers like `exportHandlers` for the `movedTo` signer. */
function server(opts: { failFrom?: number; calls?: string[] } = {}): ImportDeps['get'] {
  let n = 0;
  return async (_h, url) => {
    opts.calls?.push(url);
    if (opts.failFrom && ++n >= opts.failFrom) return { status: 0, json: null };
    const a = exportAccess(oldDb, 'alice', MAIN, NOW);
    if (!a.ok) return { status: a.status, json: null };
    const u = new URL(url);
    const parts = u.pathname.split('/').filter(Boolean); // ap export alice [collection]
    if (parts.length === 3) return { status: 200, json: JSON.parse(JSON.stringify(exportManifest(oldDb, a, NOW))) };
    if (!isExportCollection(parts[3])) return { status: 404, json: null };
    return { status: 200, json: JSON.parse(JSON.stringify(exportPage(oldDb, a, parts[3], u.searchParams.get('after') ?? '', NOW))) };
  };
}
const deps = (o: Partial<ImportDeps> = {}): ImportDeps => ({
  get: server(), fetchActor: async (url) => ({ id: url, handle: 'alice', displayName: null, inboxUrl: 'x', sharedInboxUrl: null, aliases: [], movedTo: MAIN }),
  freeBytes: () => Number.MAX_SAFE_INTEGER, sleep: async () => {}, now: () => NOW, ...o,
});
const job = () => db.select().from(accountImport).get()!;
const begin = () => db.insert(accountImport).values({ userId: 'm1', sourceActorUrl: OLD, exportUrl: exportUrlOf(OLD)! }).returning().get();

describe('import (#1974)', () => {
  it('derives the export URL from the old actor and refuses other shapes', () => {
    expect(exportUrlOf(OLD)).toBe('https://old.example/ap/export/alice');
    expect(exportUrlOf('https://old.example/users/alice')).toBeNull();
    expect(exportUrlOf('http://old.example/ap/users/alice')).toBeNull();
  });

  it('imports tracks with their visibility and ridden tracks as history outings, never the synced ones', async () => {
    mkTrack(1, { visibility: 'public', name: 'Loop', status: 'published' });
    mkTrack(2, { visibility: 'private', status: 'draft' });
    mkTrack(3, { source: 'osm', externalId: 'osm3', visibility: 'public' });
    oldDb.insert(outing).values({ id: 'out1', slug: 'so1', trackSnapshot: { name: 't', geometry: geom } as never, title: 'Sunday ride', startsAt: new Date('2026-11-01T08:00:00Z'), meetingLat: 0, meetingLon: 0, ownerId: 'o1', createdBy: 'o1' }).run();
    oldDb.insert(outingRide).values({ id: 'r1', outingId: 'out1', authorUserId: 'o1', geometry: geom, distanceM: 222, gainM: 2, times: [1_000, 2_000, 3_000] }).run();
    oldDb.insert(outingRideMoment).values({ rideId: 'r1', lat: 0, lon: 0.001, at: 2_000, name: 'View', type: 'photo' }).run();
    const id = begin().id;
    await runImport(db, id, deps());

    expect(job().status).toBe('done');
    const mine = db.select().from(track).where(eq(track.createdBy, 'm1')).all();
    expect(mine.map((t) => [t.name, t.visibility, t.status]).sort()).toEqual([['Loop', 'public', 'published'], ['Track 2', 'private', 'draft']]);
    expect(mine.every((t) => t.slug !== 's-1' && t.slug !== 's-2')).toBe(true); // new secret slugs
    const o = db.select().from(outing).where(eq(outing.createdBy, 'm1')).all();
    expect(o).toHaveLength(1);
    expect(o[0]).toMatchObject({ title: 'Sunday ride', status: 'done', visibility: 'invite' });
    const ride = db.select().from(outingRide).where(eq(outingRide.outingId, o[0].id)).get()!;
    expect(ride.times).toEqual([1_000, 2_000, 3_000]);
    expect(db.select().from(outingRideMoment).where(eq(outingRideMoment.rideId, ride.id)).all()).toHaveLength(1);
    expect(job().progress.tracks).toMatchObject({ total: 2, done: 2, finished: true });
    expect(job().progress.rides).toMatchObject({ total: 1, done: 1 });
  });

  it('never duplicates when run again (items already imported are skipped)', async () => {
    mkTrack(1);
    oldDb.insert(outing).values({ id: 'out1', slug: 'so1', trackSnapshot: { name: 't', geometry: geom } as never, title: 'R', startsAt: NOW, meetingLat: 0, meetingLon: 0, ownerId: 'o1', createdBy: 'o1' }).run();
    oldDb.insert(outingRide).values({ id: 'r1', outingId: 'out1', authorUserId: 'o1', geometry: geom, distanceM: 222 }).run();
    const id = begin().id;
    await runImport(db, id, deps());
    db.update(accountImport).set({ status: 'pending', progress: {} }).where(eq(accountImport.id, id)).run();
    await runImport(db, id, deps());
    expect(db.select().from(track).where(eq(track.createdBy, 'm1')).all()).toHaveLength(1);
    expect(db.select().from(outing).where(eq(outing.createdBy, 'm1')).all()).toHaveLength(1);
    // track, ride, ride ⇒ outing link, outing (enriching the ride's entry)
    expect(db.select().from(accountImportItem).all().map((i) => i.kind).sort()).toEqual(['outing', 'ride', 'rideOuting', 'track']);
    expect(job().progress.tracks.skipped).toBe(1);
  });

  it('resumes where it stopped after a cut (second page unreachable, then back)', async () => {
    for (let i = 1; i <= 120; i++) mkTrack(i);
    const id = begin().id;
    // manifest (1), first page (2), then everything fails
    await runImport(db, id, deps({ get: server({ failFrom: 3 }) }));
    expect(job()).toMatchObject({ status: 'failed', error: 'importUnreachable' });
    expect(db.select().from(track).where(eq(track.createdBy, 'm1')).all()).toHaveLength(100);
    expect(job().progress.tracks.next).toContain('after=');

    const calls: string[] = [];
    await runImport(db, id, deps({ get: server({ calls }) }));
    expect(job().status).toBe('done');
    expect(db.select().from(track).where(eq(track.createdBy, 'm1')).all()).toHaveLength(120);
    expect(calls.filter((u) => u.endsWith('/tracks'))).toHaveLength(0); // first page not read again
  });

  it('refuses cleanly without enough disk space, before writing anything', async () => {
    mkTrack(1);
    const id = begin().id;
    await runImport(db, id, deps({ freeBytes: () => 10 }));
    expect(job()).toMatchObject({ status: 'failed', error: 'importNoSpace' });
    expect(db.select().from(track).where(eq(track.createdBy, 'm1')).all()).toHaveLength(0);
  });

  it('reports the export being closed or not granted, and ignores a page outside the old server', async () => {
    mkTrack(1);
    const id = begin().id;
    await runImport(db, id, deps({ get: async () => ({ status: 403, json: null }) }));
    expect(job().error).toBe('importNotMoved');
    db.update(accountImport).set({ status: 'pending', error: null }).where(eq(accountImport.id, id)).run();
    await runImport(db, id, deps({ get: async () => ({ status: 410, json: null }) }));
    expect(job().error).toBe('importClosed');
    db.update(accountImport).set({ status: 'pending', error: null, progress: {} }).where(eq(accountImport.id, id)).run();
    const real = server();
    await runImport(db, id, deps({ get: async (h, u) => { const r = await real(h, u); const j = r.json as { next?: string | null; items?: unknown[] }; if (j?.items) j.next = 'https://evil.example/x'; return r; } }));
    expect(job().error).toBe('importBadPage');
  });

  it('skips invalid items without stopping', async () => {
    mkTrack(1);
    mkTrack(2, { geometry: { type: 'Point', coordinates: [0, 0] } as never });
    const id = begin().id;
    await runImport(db, id, deps());
    expect(job().status).toBe('done');
    expect(job().progress.tracks).toMatchObject({ done: 1, failed: 1 });
  });

  it('starts only if the old account really moved to this one, and one job per old account', async () => {
    mkTrack(1);
    const bad = await startImport(db, 'm1', deps({ fetchActor: async (u) => ({ id: u, handle: 'alice', displayName: null, inboxUrl: 'x', sharedInboxUrl: null, aliases: [], movedTo: null }) }));
    expect(bad).toEqual({ ok: false, error: 'importNotMoved' });
    expect(importState(db, 'm1')).toMatchObject({ canStart: true, imports: [] });
    const r = await startImport(db, 'm1', deps());
    expect(r.ok).toBe(true);
    await (globalThis as { __singletrackImportChain?: Promise<unknown> }).__singletrackImportChain;
    expect(importState(db, 'm1').imports).toHaveLength(1);
    expect(importState(db, 'm1').imports[0]).toMatchObject({ status: 'done', source: 'alice@old.example' });
    const again = await startImport(db, 'm1', deps());
    await (globalThis as { __singletrackImportChain?: Promise<unknown> }).__singletrackImportChain;
    expect(again.ok && again.id).toBe(r.ok && r.id);
    expect(db.select().from(track).where(and(eq(track.createdBy, 'm1'))).all()).toHaveLength(1);
  });

  it('has no alias, nothing to start', async () => {
    db.delete(accountAlias).run();
    expect(await startImport(db, 'm1', deps())).toEqual({ ok: false, error: 'importNoAlias' });
    expect(importState(db, 'm1').canStart).toBe(false);
  });
});

describe('import of past outings, media and answers (#1977)', () => {
  let oldDir: string;
  let newDir: string;
  const T = new Date('2026-11-01T08:00:00Z').getTime();
  const geom2 = { type: 'LineString', coordinates: [[6, 43, 10], [6, 43.001, 12], [6, 43.002, 11]] } as never;
  const jpeg = () => sharp({ create: { width: 40, height: 30, channels: 3, background: '#3355aa' } }).jpeg().toBuffer();

  beforeEach(() => {
    oldDir = mkdtempSync(join(tmpdir(), 'st-old-'));
    newDir = mkdtempSync(join(tmpdir(), 'st-new-'));
    vi.stubEnv('MEDIA_DIR', newDir);
  });
  afterEach(() => { rmSync(oldDir, { recursive: true, force: true }); rmSync(newDir, { recursive: true, force: true }); });

  /** The old server's media route, in process (same access rule and file lookup as `exportHandlers.media`). */
  const download = (calls: string[] = []): NonNullable<ImportDeps['download']> => async (_h, url, dest) => {
    calls.push(url);
    const a = exportAccess(oldDb, 'alice', MAIN, NOW);
    if (!a.ok) return { status: a.status };
    const f = exportMediaFile(oldDb, a, url.split('/').pop()!, NOW, oldDir);
    if (!f) return { status: 404 };
    copyFileSync(f.path, dest);
    return { status: 200 };
  };

  /** Past outing organised by the old account: Bob came, both posted a photo, Carl posted a video, my ride with times. */
  async function pastOuting() {
    oldDb.insert(user).values({ id: 'carl', name: 'Carl', email: 'c@old.test' }).run();
    oldDb.insert(outing).values({
      id: 'out1', slug: 'so1', trackSnapshot: { name: 'Planned', geometry: geom2 } as never, title: 'Sunday ride', description: 'Coffee after',
      startsAt: new Date(T), meetingLat: 43, meetingLon: 6, meetingLabel: 'Church', level: 'enduro', ownerId: 'o1', createdBy: 'o1',
    }).run();
    oldDb.insert(invitation).values([
      { id: 'ib', outingId: 'out1', tokenHash: 'h1', name: 'Bob', status: 'yes' },
      { id: 'ic', outingId: 'out1', tokenHash: 'h2', name: 'Carl', status: 'maybe', userId: 'carl' },
    ]).run();
    oldDb.insert(outingRide).values({ id: 'r1', outingId: 'out1', authorUserId: 'o1', geometry: geom2, distanceM: 222, gainM: 2, times: [T, T + 60_000, T + 120_000] }).run();
    oldDb.insert(outingPhoto).values([
      { id: 'p1', outingId: 'out1', authorUserId: 'o1', width: 40, height: 30, takenAt: T + 60_000 },
      { id: 'p2', outingId: 'out1', invitationId: 'ib', width: 40, height: 30, lat: 43.002, lon: 6 },
    ]).run();
    oldDb.insert(outingVideo).values({ id: 'v1', outingId: 'out1', invitationId: 'ic', status: 'ready', width: 640, height: 360, durationMs: 4000, takenAt: T + 90_000 }).run();
    oldDb.insert(outingVideo).values({ id: 'v2', outingId: 'out1', invitationId: 'ic', status: 'pending', width: 640, height: 360, durationMs: 4000 }).run();
    mkdirSync(join(oldDir, 'out1'), { recursive: true });
    for (const id of ['p1', 'p2']) writeFileSync(join(oldDir, 'out1', `${id}.jpg`), await jpeg());
    writeFileSync(videoFile(oldDir, 'out1', 'v1', 'mp4'), Buffer.from('not really an mp4'));
  }

  it('brings a past outing with every participant\'s photos and videos into the ride\'s history entry, summary included', async () => {
    await pastOuting();
    const id = begin().id;
    await runImport(db, id, deps({ download: download() }));
    expect(job()).toMatchObject({ status: 'done' });

    const outs = db.select().from(outing).where(eq(outing.createdBy, 'm1')).all();
    expect(outs).toHaveLength(1); // the ride's entry, enriched: not a second outing
    const o = outs[0];
    expect(o).toMatchObject({ title: 'Sunday ride', description: 'Coffee after', meetingLabel: 'Church', level: 'enduro', status: 'done', visibility: 'invite', ownerId: 'm1' });
    expect(o.startsAt.getTime()).toBe(T);
    expect(o.trackSnapshot.name).toBe('Planned');
    expect(o.referenceRideId).toBeTruthy();
    expect(db.select({ name: invitation.name, status: invitation.status, email: invitation.userId }).from(invitation).where(eq(invitation.outingId, o.id)).all()
      .sort((a, b) => a.name.localeCompare(b.name))).toEqual([{ name: 'Bob', status: 'yes', email: null }, { name: 'Carl', status: 'maybe', email: null }]);

    const photos = db.select().from(outingPhoto).where(eq(outingPhoto.outingId, o.id)).all();
    expect(photos).toHaveLength(2);
    const bob = db.select().from(invitation).where(and(eq(invitation.outingId, o.id), eq(invitation.name, 'Bob'))).get()!;
    expect(photos.find((p) => p.authorUserId === 'm1')).toMatchObject({ takenAt: T + 60_000, invitationId: null });
    expect(photos.find((p) => p.invitationId === bob.id)).toMatchObject({ lat: 43.002, lon: 6 });
    for (const p of photos) {
      expect(existsSync(join(newDir, o.id, `${p.id}.jpg`))).toBe(true);
      expect(existsSync(join(newDir, o.id, `${p.id}.thumb.jpg`))).toBe(true);
    }
    const videos = db.select().from(outingVideo).where(eq(outingVideo.outingId, o.id)).all();
    expect(videos).toHaveLength(1); // the pending one is not exported
    expect(videos[0]).toMatchObject({ status: 'ready', durationMs: 4000, width: 640, encoder: null });
    expect(existsSync(videoFile(newDir, o.id, videos[0].id, 'mp4'))).toBe(true); // copied as is, not converted again

    const recap = buildRecap(db, o, { kind: 'organizer', userId: 'm1' });
    expect(recap.track).toBeTruthy();
    expect(recap.media).toHaveLength(3);
    expect(job().progress.outings).toMatchObject({ total: 1, done: 1 });
    expect(job().progress.media).toMatchObject({ total: 3, done: 3 });
  });

  it('never duplicates outings, participants or media when run again', async () => {
    await pastOuting();
    const id = begin().id;
    await runImport(db, id, deps({ download: download() }));
    db.update(accountImport).set({ status: 'pending', progress: {} }).where(eq(accountImport.id, id)).run();
    const calls: string[] = [];
    await runImport(db, id, deps({ download: download(calls) }));
    expect(job().status).toBe('done');
    expect(calls).toHaveLength(0); // files not fetched again
    expect(db.select().from(outing).where(eq(outing.createdBy, 'm1')).all()).toHaveLength(1);
    expect(db.select().from(invitation).all()).toHaveLength(2);
    expect(db.select().from(outingPhoto).all()).toHaveLength(2);
    expect(db.select().from(outingVideo).all()).toHaveLength(1);
    expect(job().progress.media).toMatchObject({ skipped: 3, done: 0 });
  });

  it('creates a history entry for a past outing without my ride, and attaches its media', async () => {
    oldDb.insert(outing).values({ id: 'out2', slug: 'so2', trackSnapshot: { name: 'Loop', geometry: geom2 } as never, title: 'Without ride', startsAt: new Date(T), meetingLat: 43, meetingLon: 6, ownerId: 'o1', createdBy: 'o1' }).run();
    oldDb.insert(outingPhoto).values({ id: 'p9', outingId: 'out2', authorUserId: 'o1', width: 40, height: 30 }).run();
    mkdirSync(join(oldDir, 'out2'), { recursive: true });
    writeFileSync(join(oldDir, 'out2', 'p9.jpg'), await jpeg());
    await runImport(db, begin().id, deps({ download: download() }));
    const o = db.select().from(outing).where(eq(outing.createdBy, 'm1')).get()!;
    expect(o).toMatchObject({ title: 'Without ride', status: 'done', visibility: 'invite', meetingLat: 43 });
    expect(db.select().from(outingPhoto).where(eq(outingPhoto.outingId, o.id)).all()).toHaveLength(1);
  });

  it('counts a media file gone on the old server as failed, and stops resumably when the old server is unreachable', async () => {
    await pastOuting();
    rmSync(join(oldDir, 'out1', 'p2.jpg'));
    const id = begin().id;
    await runImport(db, id, deps({ download: download() }));
    expect(job().progress.media).toMatchObject({ done: 2, failed: 1 });

    db.delete(outingPhoto).run(); db.delete(outingVideo).run(); db.delete(accountImportItem).where(eq(accountImportItem.kind, 'media')).run();
    db.update(accountImport).set({ status: 'pending', progress: {} }).where(eq(accountImport.id, id)).run();
    await runImport(db, id, deps({ download: async () => ({ status: 0 }) }));
    expect(job()).toMatchObject({ status: 'failed', error: 'importUnreachable' });
  });

  it('counts media file sizes in the disk check', async () => {
    await pastOuting();
    const id = begin().id;
    const real = server();
    const get: ImportDeps['get'] = async (h, u) => {
      const r = await real(h, u);
      const j = r.json as { collections?: Record<string, { fileBytes?: number }> };
      if (j?.collections) j.collections.media.fileBytes = 1e9; // announced files
      return r;
    };
    await runImport(db, id, deps({ get, download: download(), freeBytes: () => 1e9 }));
    expect(job()).toMatchObject({ status: 'failed', error: 'importNoSpace' });
    expect(db.select().from(outing).where(eq(outing.createdBy, 'm1')).all()).toHaveLength(0);
  });

  it('sends again the answers to upcoming remote outings from the main account', async () => {
    const { remoteActor, remoteOuting, remoteResponse: rr } = await import('@/db/schema');
    const EV = 'https://c.example/ap/outings/e1';
    const later = new Date(NOW.getTime() + 7 * 86_400_000);
    const ra = oldDb.insert(remoteActor).values({ id: 'ra1', actorUrl: 'https://c.example/ap/users/zoe', handle: 'zoe', domain: 'c.example', inboxUrl: 'https://c.example/inbox', fetchedAt: NOW } as never).returning().get();
    const ro = oldDb.insert(remoteOuting).values({ objectUrl: EV, remoteActorId: ra.id, title: 'Next', startsAt: later, meetingLat: 43, meetingLon: 6, fetchedAt: NOW, updatedAt: NOW }).returning().get();
    oldDb.insert(rr).values({ remoteOutingId: ro.id, userId: 'o1', answer: 'maybe', state: 'accepted' } as never).run();
    const sent: unknown[] = [];
    const ev: EventData = {
      objectUrl: EV, actorUrl: 'https://c.example/ap/users/zoe', title: 'Next', description: null, startsAt: later, lat: 43, lon: 6, label: null,
      ext: { v: 1, level: 'sportif', ebike: 'yes', visibility: 'public', maxParticipants: null, yesCount: 0, status: 'planned', track: null },
    };
    await runImport(db, begin().id, deps({
      join: {
        deliver: async (_h, _to, m) => { sent.push(m); },
        fetchEvent: async () => ev,
        lookupActor: async (actorUrl) => ({ actorUrl, handle: 'zoe', displayName: 'Zoé', inboxUrl: `${actorUrl}/inbox`, sharedInboxUrl: null }),
      },
    }));
    expect(job().progress.responses).toMatchObject({ total: 1, done: 1 });
    expect(db.select().from(remoteResponse).where(eq(remoteResponse.userId, 'm1')).get()).toMatchObject({ answer: 'maybe' });
    expect(sent).toHaveLength(1);
  });
});
