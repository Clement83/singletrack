import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb, type Db } from '@/db';
import { friendship, invitation, outing, outingPhoto, outingRide, outingRideMoment, outingVideo, remoteActor, remoteOuting, remoteResponse, remoteRide, track, user } from '@/db/schema';
import { pairKey, remotePairKey } from '@/lib/friends';
import { EXPORT_PAGE_ITEMS, exportAccess, exportManifest, exportMediaFile, exportPage, type ExportAccess } from '@/lib/federation/export';
import { _resetRateLimit } from '@/lib/outings/rate-limit';

// Export endpoint of a moved account (#1971): access rule, manifest, pages, media with Range, nothing about third parties beyond
// first names and media of shared past outings.
const state = vi.hoisted(() => ({ db: undefined as unknown }));
vi.mock('@/db', async (orig) => ({ ...(await orig<typeof import('@/db')>()), getDb: () => state.db }));

const NEW = 'https://new.example/ap/users/alice';
const NOW = new Date('2026-12-02T10:00:00Z');
const MOVED = new Date('2026-11-30T10:00:00Z');
const PAST = new Date('2026-11-01T08:00:00Z');
const FUTURE = new Date('2026-12-20T08:00:00Z');
const geom = { type: 'LineString', coordinates: [[0, 0], [0, 1]] } as never;
let db: Db;
let dir: string;

beforeEach(() => {
  vi.stubEnv('FEDERATION', 'on');
  vi.stubEnv('FEDERATION_KEY_ENC', Buffer.alloc(32, 3).toString('base64'));
  vi.stubEnv('PUBLIC_URL', 'https://old.example');
  vi.stubEnv('BETTER_AUTH_URL', 'https://old.example');
  dir = mkdtempSync(join(tmpdir(), 'st-export-'));
  vi.stubEnv('MEDIA_DIR', dir);
  const h = openDb(':memory:');
  db = h.db;
  state.db = h;
  _resetRateLimit();
  db.insert(user).values([
    { id: 'u1', name: 'Alice', email: 'alice@secret.test', handle: 'alice', movedTo: NEW, movedAt: MOVED },
    { id: 'u2', name: 'Bob', email: 'bob@secret.test', handle: 'bob' },
  ]).run();
});
afterEach(() => vi.unstubAllEnvs());

const ok = (a: ExportAccess) => { if (!a.ok) throw new Error(`access ${a.status}`); return a; };
const access = () => ok(exportAccess(db, 'alice', NEW, NOW));
const mkTrack = (id: string, createdBy: string, source: 'manual' | 'osm' = 'manual', visibility: 'public' | 'private' = 'private') =>
  db.insert(track).values({ id, slug: `s-${id}`, source, externalId: source === 'osm' ? id : null, name: id, geometry: geom, bboxMinLon: 0, bboxMinLat: 0, bboxMaxLon: 0, bboxMaxLat: 1, startLon: 0, startLat: 0, distanceM: 1, createdBy, visibility }).run();
const mkOuting = (id: string, o: Partial<typeof outing.$inferInsert> = {}) =>
  db.insert(outing).values({ id, slug: `s-${id}`, trackSnapshot: { name: 't', geometry: geom } as never, title: id, startsAt: PAST, meetingLat: 0, meetingLon: 0, ownerId: 'u1', createdBy: 'u1', ...o }).run();
const mkGuest = (id: string, outingId: string, userId: string | null, name: string, status: 'yes' | 'no' = 'yes') =>
  db.insert(invitation).values({ id, outingId, tokenHash: `h-${id}`, userId, name, status }).run();
const mkPhoto = (outingId: string, id: string, author: string | null, invitationId: string | null = null, bytes = 'jpegdata') => {
  db.insert(outingPhoto).values({ id, outingId, authorUserId: author, invitationId, width: 10, height: 10 }).run();
  mkdirSync(join(dir, outingId), { recursive: true });
  writeFileSync(join(dir, outingId, `${id}.jpg`), bytes);
};
const ids = (items: { id: string }[]) => items.map((i) => i.id);

describe('access (#1971)', () => {
  it('serves the movedTo actor only: 404 not moved, 403 other or no signature, 410 after 90 days', () => {
    expect(exportAccess(db, 'bob', NEW, NOW)).toEqual({ ok: false, status: 404 });
    expect(exportAccess(db, 'nobody', NEW, NOW)).toEqual({ ok: false, status: 404 });
    expect(exportAccess(db, 'alice', null, NOW)).toEqual({ ok: false, status: 403 });
    expect(exportAccess(db, 'alice', 'https://evil.example/ap/users/alice', NOW)).toEqual({ ok: false, status: 403 });
    expect(exportAccess(db, 'alice', NEW, NOW).ok).toBe(true);
    expect(exportAccess(db, 'Alice', NEW, NOW).ok).toBe(true);
    expect(exportAccess(db, 'alice', NEW, new Date(MOVED.getTime() + 89 * 86_400_000)).ok).toBe(true);
    expect(exportAccess(db, 'alice', NEW, new Date(MOVED.getTime() + 90 * 86_400_000))).toEqual({ ok: false, status: 410 });
  });
});

describe('collections', () => {
  it('tracks: mine of every visibility, never synced copies nor somebody else’s; paginated by 100 with next', () => {
    for (let i = 0; i < 130; i++) mkTrack(`t${String(i).padStart(3, '0')}`, 'u1', 'manual', i % 2 ? 'public' : 'private');
    mkTrack('osm-1', 'u1', 'osm', 'public');
    mkTrack('bobs', 'u2');
    const p1 = exportPage(db, access(), 'tracks', '', NOW);
    expect(p1.items).toHaveLength(EXPORT_PAGE_ITEMS);
    expect(p1.next).toBe('https://old.example/ap/export/alice/tracks?after=t099');
    const p2 = exportPage(db, access(), 'tracks', 't099', NOW);
    expect(ids(p2.items)).toEqual(Array.from({ length: 30 }, (_, i) => `t${100 + i}`));
    expect(p2.next).toBeNull();
    expect(p1.items[0]).toMatchObject({ kind: 'track', visibility: 'private', geometry: geom });
  });

  it('outings: past ones organised or joined, participants by first name, never an email; media of every participant', () => {
    mkOuting('o-org');
    mkGuest('g-bob', 'o-org', 'u2', 'Bob');
    mkGuest('g-anon', 'o-org', null, 'Chloé');
    mkOuting('o-future', { startsAt: FUTURE });
    mkOuting('o-cancel', { status: 'cancelled' });
    mkOuting('o-bob', { ownerId: 'u2', createdBy: 'u2' });
    mkGuest('g-alice', 'o-bob', 'u1', 'Alice');
    mkOuting('o-declined', { ownerId: 'u2', createdBy: 'u2' });
    mkGuest('g-alice-no', 'o-declined', 'u1', 'Alice', 'no');
    const page = exportPage(db, access(), 'outings', '', NOW);
    expect(ids(page.items).sort()).toEqual(['o-bob', 'o-org']);
    const org = page.items.find((o) => o.id === 'o-org')!;
    expect(org.role).toBe('organizer');
    expect((org.participants as { name: string; me: boolean }[]).map((p) => p.name).sort()).toEqual(['Alice', 'Bob', 'Chloé']);
    expect(page.items.find((o) => o.id === 'o-bob')).toMatchObject({ role: 'guest' });
    expect((page.items.find((o) => o.id === 'o-bob')!.participants as { name: string; me: boolean }[]).find((p) => p.me)?.name).toBe('Alice');

    mkPhoto('o-org', 'p-mine', 'u1');
    mkPhoto('o-org', 'p-bob', 'u2', 'g-bob');
    mkPhoto('o-bob', 'p-bob2', 'u2');
    mkPhoto('o-future', 'p-future', 'u1');
    mkPhoto('o-declined', 'p-declined', 'u2');
    db.insert(outingVideo).values([
      { id: 'v-ready', outingId: 'o-org', authorUserId: 'u2', invitationId: 'g-bob', status: 'ready', width: 1, height: 1, durationMs: 3000 },
      { id: 'v-pending', outingId: 'o-org', authorUserId: 'u1', status: 'pending', width: 1, height: 1, durationMs: 3000 },
    ]).run();
    writeFileSync(join(dir, 'o-org', 'v-ready.video.mp4'), 'mp4data!');
    const media = exportPage(db, access(), 'media', '', NOW).items;
    expect(ids(media).sort()).toEqual(['p-bob', 'p-bob2', 'p-mine', 'v-ready']);
    expect(media.find((m) => m.id === 'p-bob')).toMatchObject({ kind: 'photo', author: 'Bob', mine: false, size: 8, url: 'https://old.example/ap/export/alice/media/p-bob' });
    expect(media.find((m) => m.id === 'p-mine')).toMatchObject({ author: 'Alice', mine: true });
    expect(media.find((m) => m.id === 'v-ready')).toMatchObject({ kind: 'video', durationMs: 3000, contentType: 'video/mp4' });

    const all = JSON.stringify([page, media, exportManifest(db, access(), NOW)]);
    expect(all).not.toContain('@secret.test');
    expect(all).not.toContain('h-g-');
  });

  it('rides: only mine (organiser or through my invitation), with moments; remote rides too', () => {
    mkOuting('o-org');
    mkGuest('g-bob', 'o-org', 'u2', 'Bob');
    mkOuting('o-bob', { ownerId: 'u2', createdBy: 'u2' });
    mkGuest('g-alice', 'o-bob', 'u1', 'Alice');
    const ride = (id: string, outingId: string, authorUserId: string | null, invitationId: string | null) =>
      db.insert(outingRide).values({ id, outingId, authorUserId, invitationId, geometry: geom, distanceM: 10, times: [1, 2] }).run();
    ride('r-org', 'o-org', 'u1', null);
    ride('r-bob', 'o-org', 'u2', 'g-bob');
    ride('r-guest', 'o-bob', null, 'g-alice');
    db.insert(outingRideMoment).values({ rideId: 'r-org', lat: 1, lon: 2, at: 5, name: 'Saut' }).run();
    db.insert(remoteActor).values({ id: 'ra', actorUrl: 'https://far.example/ap/users/zoe', handle: 'zoe', domain: 'far.example', inboxUrl: 'https://far.example/inbox', fetchedAt: NOW }).run();
    db.insert(remoteOuting).values({ id: 'ro', objectUrl: 'https://far.example/ap/outings/1', remoteActorId: 'ra', title: 'Far', startsAt: PAST, meetingLat: 0, meetingLon: 0, fetchedAt: NOW, updatedAt: NOW }).run();
    db.insert(remoteRide).values({ id: 'rr', remoteOutingId: 'ro', userId: 'u1', geometry: geom, distanceM: 5 }).run();
    const items = exportPage(db, access(), 'rides', '', NOW).items;
    expect(ids(items).sort()).toEqual(['r-guest', 'r-org', 'rr']);
    expect(items.find((r) => r.id === 'r-org')).toMatchObject({ times: [1, 2], moments: [{ lat: 1, lon: 2, at: 5, name: 'Saut', type: null }] });
    expect(items.find((r) => r.id === 'rr')).toMatchObject({ kind: 'remoteRide', eventUrl: 'https://far.example/ap/outings/1' });
  });

  it('remote outings joined, friends as actor URLs, answers to upcoming remote outings', () => {
    db.insert(remoteActor).values({ id: 'ra', actorUrl: 'https://far.example/ap/users/zoe', handle: 'zoe', domain: 'far.example', displayName: 'Zoé', inboxUrl: 'https://far.example/inbox', fetchedAt: NOW }).run();
    db.insert(remoteOuting).values([
      { id: 'ro-past', objectUrl: 'https://far.example/ap/outings/1', remoteActorId: 'ra', title: 'Past', startsAt: PAST, meetingLat: 0, meetingLon: 0, fetchedAt: NOW, updatedAt: NOW },
      { id: 'ro-next', objectUrl: 'https://far.example/ap/outings/2', remoteActorId: 'ra', title: 'Next', startsAt: FUTURE, meetingLat: 0, meetingLon: 0, fetchedAt: NOW, updatedAt: NOW },
    ]).run();
    db.insert(remoteResponse).values([
      { remoteOutingId: 'ro-past', userId: 'u1', answer: 'yes', state: 'accepted' },
      { remoteOutingId: 'ro-next', userId: 'u1', answer: 'maybe', state: 'accepted' },
    ]).run();
    db.insert(friendship).values([
      { id: 'f1', requesterId: 'u1', addresseeId: 'u2', pairKey: pairKey('u1', 'u2'), status: 'accepted' },
      { id: 'f2', requesterId: 'u1', remoteActorId: 'ra', pairKey: remotePairKey('u1', 'ra'), status: 'accepted' },
    ]).run();
    expect(exportPage(db, access(), 'outings', '', NOW).items).toEqual([expect.objectContaining({ id: 'ro-past', kind: 'remoteOuting', organizer: 'https://far.example/ap/users/zoe' })]);
    expect(exportPage(db, access(), 'friends', '', NOW).items).toEqual([
      { id: 'f1', kind: 'friend', actor: 'https://old.example/ap/users/bob', name: 'Bob' },
      { id: 'f2', kind: 'friend', actor: 'https://far.example/ap/users/zoe', name: 'Zoé' },
    ]);
    expect(exportPage(db, access(), 'responses', '', NOW).items).toEqual([
      { id: 'ro-next', kind: 'response', eventUrl: 'https://far.example/ap/outings/2', answer: 'maybe', state: 'accepted', startsAt: FUTURE.toISOString() },
    ]);
  });

  it('manifest: counts, sizes and first pages of every collection', () => {
    mkTrack('t1', 'u1');
    mkOuting('o1');
    mkPhoto('o1', 'p1', 'u1', null, '12345');
    const m = exportManifest(db, access(), NOW);
    expect(m).toMatchObject({ format: 'singletrack:export/1', actor: 'https://old.example/ap/users/alice', movedTo: NEW, expiresAt: '2027-02-28T10:00:00.000Z' });
    expect(m.collections.tracks).toMatchObject({ count: 1, first: 'https://old.example/ap/export/alice/tracks' });
    expect(m.collections.media).toMatchObject({ count: 1, fileBytes: 5 });
    expect(m.collections.tracks.bytes).toBeGreaterThan(0);
    expect(Object.keys(m.collections)).toEqual(['tracks', 'outings', 'rides', 'media', 'friends', 'responses']);
  });

  it('media file: only of an exported outing', () => {
    mkOuting('o1');
    mkOuting('o-other', { ownerId: 'u2', createdBy: 'u2' });
    mkPhoto('o1', 'p1', 'u1');
    mkPhoto('o-other', 'p2', 'u2');
    expect(exportMediaFile(db, access(), 'p1', NOW, dir)?.contentType).toBe('image/jpeg');
    expect(exportMediaFile(db, access(), 'p2', NOW, dir)).toBeNull();
    expect(exportMediaFile(db, access(), '../../etc/passwd', NOW, dir)).toBeNull();
  });
});

describe('HTTP', () => {
  const ctx = (p: Record<string, string>) => ({ params: Promise.resolve(p) });
  const handlers = async (signer: string | null) => (await import('@/lib/federation/export-http')).exportHandlers(async () => signer, () => NOW);

  it('signed by movedTo: manifest and pages; any other signature 403; after 90 days 410; not moved 404', async () => {
    const h = await handlers(NEW);
    const res = await h.manifest(new Request('https://old.example/ap/export/alice'), ctx({ handle: 'alice' }));
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect((await res.json()).format).toBe('singletrack:export/1');
    expect((await h.page(new Request('https://old.example/ap/export/alice/tracks'), ctx({ handle: 'alice', collection: 'tracks' }))).status).toBe(200);
    expect((await h.page(new Request('https://old.example/ap/export/alice/emails'), ctx({ handle: 'alice', collection: 'emails' }))).status).toBe(404);
    expect((await h.manifest(new Request('https://old.example/ap/export/bob'), ctx({ handle: 'bob' }))).status).toBe(404);
    const other = await handlers('https://evil.example/ap/users/x');
    expect((await other.manifest(new Request('https://old.example/ap/export/alice'), ctx({ handle: 'alice' }))).status).toBe(403);
    expect((await other.page(new Request('https://old.example/ap/export/alice/tracks'), ctx({ handle: 'alice', collection: 'tracks' }))).status).toBe(403);
    const late = (await import('@/lib/federation/export-http')).exportHandlers(async () => NEW, () => new Date(MOVED.getTime() + 91 * 86_400_000));
    expect((await late.manifest(new Request('https://old.example/ap/export/alice'), ctx({ handle: 'alice' }))).status).toBe(410);
  });

  it('media: whole file, then by Range (206), unsatisfiable range 416, unsigned 403', async () => {
    mkOuting('o1');
    mkPhoto('o1', 'p1', 'u1', null, '0123456789');
    const h = await handlers(NEW);
    const p = { handle: 'alice', collection: 'media', id: 'p1' };
    const whole = await h.media(new Request('https://old.example/ap/export/alice/media/p1'), ctx(p));
    expect(whole.status).toBe(200);
    expect(await whole.text()).toBe('0123456789');
    const part = await h.media(new Request('https://old.example/ap/export/alice/media/p1', { headers: { range: 'bytes=2-5' } }), ctx(p));
    expect(part.status).toBe(206);
    expect(part.headers.get('content-range')).toBe('bytes 2-5/10');
    expect(await part.text()).toBe('2345');
    const tail = await h.media(new Request('https://old.example/ap/export/alice/media/p1', { headers: { range: 'bytes=8-' } }), ctx(p));
    expect(await tail.text()).toBe('89');
    expect((await h.media(new Request('https://old.example/ap/export/alice/media/p1', { headers: { range: 'bytes=50-' } }), ctx(p))).status).toBe(416);
    expect((await h.media(new Request('https://old.example/ap/export/alice/tracks/p1'), ctx({ ...p, collection: 'tracks' }))).status).toBe(404);
    expect((await (await handlers(null)).media(new Request('https://old.example/ap/export/alice/media/p1'), ctx(p))).status).toBe(403);
  });

  it('rate limit: 429 with Retry-After beyond 120 requests a minute for one export', async () => {
    const h = await handlers(NEW);
    let last: Response | undefined;
    for (let i = 0; i < 121; i++) last = await h.page(new Request('https://old.example/ap/export/alice/friends', { headers: { 'x-forwarded-for': `10.0.0.${i % 50}` } }), ctx({ handle: 'alice', collection: 'friends' }));
    expect(last!.status).toBe(429);
    expect(last!.headers.get('retry-after')).toBe('60');
  });

  it('federation off: 404', async () => {
    vi.stubEnv('FEDERATION', 'off');
    const h = await handlers(NEW);
    expect((await h.manifest(new Request('https://old.example/ap/export/alice'), ctx({ handle: 'alice' }))).status).toBe(404);
  });

  it('real Fedify signer: an unsigned request has no key owner', async () => {
    const { fedifySigner } = await import('@/lib/federation/export-http');
    vi.stubEnv('FEDERATION_DB', ':memory:');
    expect(await fedifySigner(new Request('http://localhost:3000/ap/export/alice'))).toBeNull();
  });
});
