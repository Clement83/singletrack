import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { openDb, type Db } from '@/db';
import { accountImport, outing, outingCoorganizer, remoteActor, user } from '@/db/schema';
import {
  importComplete, keepMainRedirect, keepOldRedirect, mainCleanupOffers, markExportRead, oldCleanupOffer, upcomingOwnedOutings,
} from '@/lib/federation/cleanup';
import { EXPORT_COLLECTIONS } from '@/lib/federation/export';
import { _resetRateLimit } from '@/lib/outings/rate-limit';

// After the merge (#1978): the offer to delete the old account shows only once everything is recovered, "Keep" hides it for good,
// and the deletion lists the upcoming outings it would cancel.
const state = vi.hoisted(() => ({ db: undefined as unknown, userId: 'u1' }));
vi.mock('@/db', async (orig) => ({ ...(await orig<typeof import('@/db')>()), getDb: () => state.db }));
vi.mock('@/lib/current-user', async (orig) => ({
  ...(await orig<typeof import('@/lib/current-user')>()),
  assertUser: async () => ({ id: state.userId }),
}));

const OLD = 'https://old.example/ap/users/paul';
const NEW = 'https://new.example/ap/users/alice';
const NOW = new Date('2026-12-02T10:00:00Z');
const FUTURE = new Date('2026-12-20T08:00:00Z');
const PAST = new Date('2026-11-01T08:00:00Z');
const geom = { type: 'LineString', coordinates: [[0, 0], [0, 1]] } as never;
let db: Db;

beforeEach(() => {
  vi.stubEnv('FEDERATION', 'on');
  vi.stubEnv('FEDERATION_KEY_ENC', Buffer.alloc(32, 3).toString('base64'));
  vi.stubEnv('PUBLIC_URL', 'https://old.example');
  vi.stubEnv('BETTER_AUTH_URL', 'https://old.example');
  const h = openDb(':memory:');
  db = h.db;
  state.db = h;
  _resetRateLimit();
  db.insert(user).values([
    { id: 'u1', name: 'Alice', email: 'alice@x.test', handle: 'alice' },
    { id: 'u2', name: 'Bob', email: 'bob@x.test', handle: 'bob' },
  ]).run();
});
afterEach(() => vi.unstubAllEnvs());

const counters = (failed = 0, finished = true) => ({ total: 2, done: 2 - failed, skipped: 0, failed, next: null, finished });
const mkImport = (id: string, status: 'pending' | 'running' | 'done' | 'failed', progress: Record<string, ReturnType<typeof counters>>, userId = 'u1') =>
  db.insert(accountImport).values({ id, userId, sourceActorUrl: OLD, exportUrl: 'https://old.example/ap/export/paul', status, progress }).run();
const all = (failed = 0) => Object.fromEntries(EXPORT_COLLECTIONS.map((c) => [c, counters(c === 'media' ? failed : 0)]));
const mkOuting = (id: string, o: Partial<typeof outing.$inferInsert> = {}) =>
  db.insert(outing).values({ id, slug: `s-${id}`, trackSnapshot: { name: 't', geometry: geom } as never, title: id, startsAt: FUTURE, meetingLat: 0, meetingLon: 0, ownerId: 'u1', createdBy: 'u1', ...o }).run();
const moveU1 = () => db.update(user).set({ movedTo: NEW, movedAt: NOW }).where(eq(user.id, 'u1')).run();

describe('main account', () => {
  it('offers only after a complete import: done, every collection finished, nothing failed', () => {
    expect(importComplete({ status: 'running', progress: all() })).toBe(false);
    expect(importComplete({ status: 'done', progress: all(1) })).toBe(false);
    expect(importComplete({ status: 'done', progress: { ...all(), media: counters(0, false) } })).toBe(false);
    expect(importComplete({ status: 'done', progress: {} })).toBe(false);
    expect(importComplete({ status: 'done', progress: all() })).toBe(true);

    mkImport('i1', 'done', all(1));
    expect(mainCleanupOffers(db, 'u1')).toEqual([]);
    db.update(accountImport).set({ progress: all() }).where(eq(accountImport.id, 'i1')).run();
    expect(mainCleanupOffers(db, 'u1')).toEqual([{ importId: 'i1', source: 'paul@old.example', deleteUrl: 'https://old.example/compte?supprimer=1#account-delete' }]);
    expect(mainCleanupOffers(db, 'u2')).toEqual([]);
  });

  it('"Keep the redirect" hides the offer for good, only for my own import', () => {
    mkImport('i1', 'done', all());
    expect(keepMainRedirect(db, 'u2', 'i1', NOW)).toBe(false);
    expect(mainCleanupOffers(db, 'u1')).toHaveLength(1);
    expect(keepMainRedirect(db, 'u1', 'i1', NOW)).toBe(true);
    expect(mainCleanupOffers(db, 'u1')).toEqual([]);
  });
});

describe('old account', () => {
  it('offers once every export collection was read to its last page, never before', () => {
    moveU1();
    for (const c of EXPORT_COLLECTIONS.slice(0, -1)) markExportRead(db, 'u1', c);
    markExportRead(db, 'u1', 'tracks'); // recorded once
    expect(db.select({ r: user.exportRead }).from(user).where(eq(user.id, 'u1')).get()!.r).toHaveLength(EXPORT_COLLECTIONS.length - 1);
    expect(oldCleanupOffer(db, 'u1', NOW)).toBeNull();
    markExportRead(db, 'u1', EXPORT_COLLECTIONS.at(-1)!);
    expect(oldCleanupOffer(db, 'u1', NOW)).toEqual({ address: 'alice@new.example', upcoming: [] });
  });

  it('not moved (or move cancelled): no offer', () => {
    for (const c of EXPORT_COLLECTIONS) markExportRead(db, 'u1', c);
    expect(oldCleanupOffer(db, 'u1', NOW)).toBeNull();
    expect(keepOldRedirect(db, 'u1', NOW)).toBe(false);
  });

  it('"Keep the redirect": the account stays a redirect, no more offer', () => {
    moveU1();
    for (const c of EXPORT_COLLECTIONS) markExportRead(db, 'u1', c);
    expect(keepOldRedirect(db, 'u1', NOW)).toBe(true);
    expect(oldCleanupOffer(db, 'u1', NOW)).toBeNull();
    expect(db.select({ m: user.movedTo }).from(user).where(eq(user.id, 'u1')).get()!.m).toBe(NEW);
  });

  it('lists the upcoming outings a deletion would cancel, co-organised ones flagged', () => {
    moveU1();
    for (const c of EXPORT_COLLECTIONS) markExportRead(db, 'u1', c);
    mkOuting('later', { startsAt: new Date(FUTURE.getTime() + 86_400_000) });
    mkOuting('soon');
    mkOuting('past', { startsAt: PAST, status: 'done' });
    mkOuting('cancelled', { status: 'cancelled' });
    mkOuting('bobs', { ownerId: 'u2', createdBy: 'u2' });
    db.insert(remoteActor).values({ id: 'ra', actorUrl: NEW, handle: 'alice', domain: 'new.example', inboxUrl: `${NEW}/inbox`, fetchedAt: NOW }).run();
    db.insert(outingCoorganizer).values({ outingId: 'soon', remoteActorId: 'ra' }).run();
    expect(upcomingOwnedOutings(db, 'u1', NOW)).toEqual([
      { slug: 's-soon', title: 'soon', startsAt: FUTURE.toISOString(), coorganized: true },
      { slug: 's-later', title: 'later', startsAt: new Date(FUTURE.getTime() + 86_400_000).toISOString(), coorganized: false },
    ]);
    expect(oldCleanupOffer(db, 'u1', NOW)!.upcoming).toHaveLength(2);
  });

  it('the export records a collection read to its last page only', async () => {
    moveU1();
    const h = (await import('@/lib/federation/export-http')).exportHandlers(async () => NEW, () => NOW);
    const ctx = (p: Record<string, string>) => ({ params: Promise.resolve(p) });
    for (const c of EXPORT_COLLECTIONS) {
      expect((await h.page(new Request(`https://old.example/ap/export/alice/${c}`), ctx({ handle: 'alice', collection: c }))).status).toBe(200);
    }
    expect(oldCleanupOffer(db, 'u1', NOW)).not.toBeNull();
    const other = (await import('@/lib/federation/export-http')).exportHandlers(async () => 'https://evil.example/ap/users/x', () => NOW);
    db.update(user).set({ exportRead: null }).where(eq(user.id, 'u1')).run();
    await other.page(new Request('https://old.example/ap/export/alice/tracks'), ctx({ handle: 'alice', collection: 'tracks' }));
    expect(db.select({ r: user.exportRead }).from(user).where(eq(user.id, 'u1')).get()!.r).toBeNull();
  });
});

describe('POST /api/profile/cleanup', () => {
  const post = async (body?: unknown) => (await import('@/app/api/profile/cleanup/route')).POST(
    new Request('https://old.example/api/profile/cleanup', { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body) }),
  );

  it('importId = main account offer; no body = old account offer; nothing to dismiss = 404', async () => {
    mkImport('i1', 'done', all());
    expect((await post({ importId: 'nope' })).status).toBe(404);
    expect((await post({ importId: 'i1' })).status).toBe(200);
    expect(mainCleanupOffers(db, 'u1')).toEqual([]);
    expect((await post()).status).toBe(404);
    moveU1();
    for (const c of EXPORT_COLLECTIONS) markExportRead(db, 'u1', c);
    expect((await post({})).status).toBe(200);
    expect(oldCleanupOffer(db, 'u1')).toBeNull();
  });
});
