import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { openDb, type Db } from '@/db';
import { invitation, outing, outingClaim, user } from '@/db/schema';
import { remoteJoin } from '@/lib/federation/remote-join';
import { hashToken, newToken } from '@/lib/outings/tokens';

/** "Join with my account" (#1824): statuses, claim created, URL built. */
let db: Db;
const yes = { supports: async () => true };
const no = { supports: async () => false };
const snap = {
  slug: '', name: 'B', geometry: { type: 'LineString', coordinates: [[6, 43], [6.01, 43]] }, bbox: [6, 43, 6.01, 43], start: [6, 43],
  distanceM: 800, elevationGainM: null, elevationLossM: null, minEle: null, maxEle: null, difficulty: null, loop: false, source: 'gpx',
  license: null, attribution: null, author: null, sourceUrl: null, takenAt: '2026-01-01',
};
function mk(id: string, extra: Partial<typeof outing.$inferInsert> = {}) {
  db.insert(outing).values({
    id, trackSnapshot: snap as never, title: id, startsAt: new Date(Date.now() + 7 * 86_400_000), meetingLat: 43, meetingLon: 6,
    visibility: 'public', ownerId: 'ua', createdBy: 'ua', openLinkEnabled: true, openLinkToken: `open-${id}-xxxxxxxxxxxxxxxx`, ...extra,
  }).run();
}

beforeEach(() => {
  vi.stubEnv('FEDERATION', 'on');
  vi.stubEnv('BETTER_AUTH_URL', 'https://a.example');
  db = openDb(':memory:').db;
  db.insert(user).values({ id: 'ua', name: 'Alice', email: 'ua@x.test' }).run();
});
afterEach(() => { vi.unstubAllEnvs(); });

describe('remoteJoin (#1824)', () => {
  it('sortie publique : pas de claim, URL /rejoindre?uri= sur le serveur cible', async () => {
    mk('o1');
    const r = await remoteJoin(db, { target: 'moi@b.example', outingId: 'o1' }, yes);
    expect(r).toEqual({ ok: true, url: `https://b.example/rejoindre?uri=${encodeURIComponent('https://a.example/ap/outings/o1')}&login_hint=moi%40b.example` });
    expect(db.select().from(outingClaim).all()).toHaveLength(0);
  });
  it('sortie non publique ou inconnue ⇒ 404 ; annulée ⇒ closed', async () => {
    mk('o2', { visibility: 'invite' });
    mk('o3', { status: 'cancelled' });
    expect(await remoteJoin(db, { target: 'b.example', outingId: 'o2' }, yes)).toEqual({ ok: false, error: 'not_found' });
    expect(await remoteJoin(db, { target: 'b.example', outingId: 'zz' }, yes)).toEqual({ ok: false, error: 'not_found' });
    expect(await remoteJoin(db, { target: 'b.example', outingId: 'o3' }, yes)).toEqual({ ok: false, error: 'closed' });
  });
  it('lien de groupe et lien perso : claim créé, URL avec claim', async () => {
    mk('o4', { visibility: 'invite' });
    const o = db.select().from(outing).where(eq(outing.id, 'o4')).get()!;
    const g = await remoteJoin(db, { target: 'b.example', openToken: o.openLinkToken }, yes);
    expect(g.ok && g.url).toMatch(/^https:\/\/b\.example\/rejoindre\?uri=.+&claim=.+ap%2Fclaims%2F/);
    const token = newToken();
    db.insert(invitation).values({ outingId: 'o4', tokenHash: hashToken(token), name: 'Paul' }).run();
    const p = await remoteJoin(db, { target: '@moi@b.example', token }, yes);
    expect(p.ok).toBe(true);
    expect(db.select().from(outingClaim).all().map((c) => c.kind).sort()).toEqual(['group', 'personal']);
  });
  it('erreurs : adresse, serveur incompatible, même serveur, requête, fédération off', async () => {
    mk('o5');
    expect(await remoteJoin(db, { target: 'pas une adresse', outingId: 'o5' }, yes)).toEqual({ ok: false, error: 'invalidAddress' });
    expect(await remoteJoin(db, { target: 'b.example', outingId: 'o5' }, no)).toEqual({ ok: false, error: 'serverIncompatible' });
    expect(await remoteJoin(db, { target: 'moi@a.example', outingId: 'o5' }, yes)).toEqual({ ok: false, error: 'sameServer' });
    expect(await remoteJoin(db, { target: 'b.example' }, yes)).toEqual({ ok: false, error: 'invalidRequest' });
    expect(await remoteJoin(db, { target: 'b.example', outingId: 'o5', token: 'x' }, yes)).toEqual({ ok: false, error: 'invalidRequest' });
    vi.stubEnv('FEDERATION', 'off');
    expect(await remoteJoin(db, { target: 'b.example', outingId: 'o5' }, yes)).toEqual({ ok: false, error: 'federationOff' });
  });
});
