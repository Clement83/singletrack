import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { openDb, type Db } from '@/db';
import { accountAlias, accountImport, accountImportItem, outing, outingRide, outingRideMoment, track, user } from '@/db/schema';
import { exportAccess, exportManifest, exportPage, isExportCollection } from '@/lib/federation/export';
import { exportUrlOf, importState, runImport, startImport, type ImportDeps } from '@/lib/federation/import';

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
    expect(db.select().from(accountImportItem).all()).toHaveLength(2);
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
