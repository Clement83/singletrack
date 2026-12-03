import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { openDb, type Db } from '@/db';
import { invitation, outing, outingClaim, outingPhoto, outingRide, user } from '@/db/schema';
import { ensureHandle } from '@/lib/federation/handle';
import { upsertRemoteActor } from '@/lib/federation/remote-actors';
import { blockActor, blockDomain } from '@/lib/federation/moderation';
import {
  CLAIM_TTL_MS, claimCode, consumeClaim, createClaim, parseJoinTarget, pruneClaims, readClaim,
} from '@/lib/federation/claims';
import { claimFromGroupLink, claimFromPersonalLink, joinUrlOn } from '@/lib/federation/claim-links';
import { eventForReader, onRemoteResponse, type OutingMsg, type OutingFedDeps } from '@/lib/federation/outings';
import { countYes, respond } from '@/lib/outings';
import { hashToken, newToken } from '@/lib/outings/tokens';

/**
 * Claim tokens (#1822): proof that a remote account followed a personal / group link. Organiser's server only: the remote
 * server is simulated by direct `onRemoteResponse` calls; the network round trip is in federation-outings.test.ts.
 */
let db: Db;
const log: OutingMsg[] = [];
const deps: OutingFedDeps = { deliver: async (_h, _to, m) => { log.push(m); } };
const yes = { supports: async () => true };
const snap = {
  slug: '', name: 'B', geometry: { type: 'LineString', coordinates: [[6, 43], [6.01, 43]] }, bbox: [6, 43, 6.01, 43], start: [6, 43],
  distanceM: 800, elevationGainM: null, elevationLossM: null, minEle: null, maxEle: null, difficulty: null, loop: false, source: 'gpx',
  license: null, attribution: null, author: null, sourceUrl: null, takenAt: '2026-01-01',
};
const obj = (id: string) => `https://a.example/ap/outings/${id}`;

function mkOuting(id: string, extra: Partial<typeof outing.$inferInsert> = {}) {
  db.insert(outing).values({
    id, trackSnapshot: snap as never, title: `Sortie ${id}`, startsAt: new Date(Date.now() + 7 * 86_400_000), meetingLat: 43, meetingLon: 6,
    visibility: 'invite', ownerId: 'ua', createdBy: 'ua', openLinkEnabled: true, openLinkToken: `open-${id}`, ...extra,
  }).run();
  return db.select().from(outing).where(eq(outing.id, id)).get()!;
}
/** Personal invitation without an account: plain token (the `/i/<token>` link) + its row. */
function mkInvite(outingId: string, extra: Partial<typeof invitation.$inferInsert> = {}) {
  const token = newToken();
  const id = db.insert(invitation).values({ outingId, tokenHash: hashToken(token), name: 'Paul', ...extra }).returning({ id: invitation.id }).get().id;
  return { token, id, row: () => db.select().from(invitation).where(eq(invitation.id, id)).get()! };
}
const actor = (domain: string, handle: string) => upsertRemoteActor(db, {
  actorUrl: `https://${domain}/ap/users/${handle}`, handle, displayName: handle, inboxUrl: `https://${domain}/ap/users/${handle}/inbox`,
});
const join = (actorUrl: string, o: string, answer: 'yes' | 'maybe' | 'no', claimUrl: string | null) =>
  onRemoteResponse(db, actorUrl, obj(o), answer, 'https://b.example/ap/joins/j1', deps, claimUrl);

beforeEach(() => {
  vi.stubEnv('FEDERATION', 'on');
  vi.stubEnv('BETTER_AUTH_URL', 'https://a.example');
  db = openDb(':memory:').db;
  db.insert(user).values({ id: 'ua', name: 'Alice', email: 'ua@x.test' }).run();
  ensureHandle(db, 'ua');
  log.length = 0;
});
afterEach(() => { vi.unstubAllEnvs(); });

describe('claims : création, lecture, usage unique (#1822)', () => {
  it('code 256 bits, seul le hash est stocké, URL /ap/claims/<code>, 15 min', () => {
    mkOuting('o1');
    const now = new Date('2099-01-01T10:00:00Z');
    const { code, url } = createClaim(db, { outingId: 'o1', kind: 'group' }, now);
    expect(code).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(url).toBe(`https://a.example/ap/claims/${code}`);
    const row = db.select().from(outingClaim).get()!;
    expect(row.codeHash).toBe(hashToken(code));
    expect(JSON.stringify(row)).not.toContain(code);
    expect(row.expiresAt.getTime() - now.getTime()).toBe(CLAIM_TTL_MS);
    expect(readClaim(db, url, now)?.outing.id).toBe('o1');
    expect(readClaim(db, code, now)?.claim.id).toBe(row.id);
    expect(readClaim(db, url, new Date(now.getTime() + CLAIM_TTL_MS))).toBeNull(); // expired
    expect(claimCode(`https://evil.example/ap/claims/${code}`)).toBeNull(); // another server's URL
    expect(claimCode(`${url}?x=1`)).toBeNull();
    expect(consumeClaim(db, row.id, actor('b.example', 'paul').id, now)).toBe(true);
    expect(consumeClaim(db, row.id, actor('c.example', 'zed').id, now)).toBe(false);
    expect(readClaim(db, url, now)).toBeNull(); // used
    expect(pruneClaims(db, new Date(now.getTime() + CLAIM_TTL_MS + 1000))).toBe(1);
  });

  it('sortie annulée, lien de groupe désactivé : claim invalide', () => {
    mkOuting('o1');
    const g = createClaim(db, { outingId: 'o1', kind: 'group' });
    const p = createClaim(db, { outingId: 'o1', kind: 'personal', invitationId: mkInvite('o1').id });
    db.update(outing).set({ openLinkEnabled: false }).run();
    expect(readClaim(db, g.url)).toBeNull();
    expect(readClaim(db, p.url)).not.toBeNull(); // a personal link does not depend on the group link
    db.update(outing).set({ status: 'cancelled' }).run();
    expect(readClaim(db, p.url)).toBeNull();
  });

  it('adresse saisie : moi@serveur ou serveur ; lien de retour sur le serveur de la personne', () => {
    expect(parseJoinTarget('Moi@B.example')).toEqual({ handle: 'moi', domain: 'b.example' });
    expect(parseJoinTarget('@moi@b.example')).toEqual({ handle: 'moi', domain: 'b.example' });
    expect(parseJoinTarget('b.example')).toEqual({ handle: null, domain: 'b.example' });
    for (const bad of ['', 'moi@', 'nodot', 'a b.example', 'x@evil.example/path', 42]) expect(parseJoinTarget(bad)).toBeNull();
    expect(joinUrlOn('b.example', obj('o1'), 'https://a.example/ap/claims/c')).toBe(
      `https://b.example/rejoindre?uri=${encodeURIComponent(obj('o1'))}&claim=${encodeURIComponent('https://a.example/ap/claims/c')}`,
    );
  });
});

describe('claims depuis un lien (#1822)', () => {
  it('lien perso : claim + Event + réponse actuelle ; révoqué 410 ; rattaché à un compte 409 ; inconnu 404', async () => {
    mkOuting('o1');
    const inv = mkInvite('o1', { status: 'maybe' });
    const r = await claimFromPersonalLink(db, inv.token, 'moi@b.example', yes);
    expect(r).toMatchObject({ ok: true, eventUrl: obj('o1'), answer: 'maybe' });
    if (!r.ok) throw new Error();
    expect(r.claimUrl).toMatch(/^https:\/\/a\.example\/ap\/claims\//);
    expect(r.joinUrl).toBe(joinUrlOn('b.example', obj('o1'), r.claimUrl, 'moi@b.example'));
    expect(readClaim(db, r.claimUrl)?.claim).toMatchObject({ kind: 'personal', invitationId: inv.id });
    expect(await claimFromPersonalLink(db, inv.token, undefined, yes)).not.toHaveProperty('joinUrl');
    expect(await claimFromPersonalLink(db, 'x'.repeat(43), undefined, yes)).toEqual({ ok: false, error: 'not_found' });
    expect(await claimFromPersonalLink(db, inv.token, 'pas une adresse', yes)).toEqual({ ok: false, error: 'invalidAddress' });
    expect(await claimFromPersonalLink(db, inv.token, 'b.example', { supports: async () => false })).toEqual({ ok: false, error: 'serverIncompatible' });

    const local = mkInvite('o1', { userId: 'ua' });
    expect(await claimFromPersonalLink(db, local.token, undefined, yes)).toEqual({ ok: false, error: 'alreadyClaimed' });
    const paul = actor('b.example', 'paul');
    const remote = mkInvite('o1', { remoteActorId: paul.id });
    expect(await claimFromPersonalLink(db, remote.token, 'zed@c.example', yes)).toEqual({ ok: false, error: 'alreadyClaimed' });
    expect(await claimFromPersonalLink(db, remote.token, 'paul@b.example', yes)).toMatchObject({ ok: true }); // the same account again
    db.update(invitation).set({ revokedAt: new Date() }).where(eq(invitation.id, inv.id)).run();
    expect(await claimFromPersonalLink(db, inv.token, undefined, yes)).toEqual({ ok: false, error: 'revoked' });
    vi.stubEnv('FEDERATION', 'off');
    expect(await claimFromPersonalLink(db, remote.token, undefined, yes)).toEqual({ ok: false, error: 'federationOff' });
  });

  it('lien de groupe : claim « pending » ; désactivé 404', async () => {
    mkOuting('o1');
    expect(await claimFromGroupLink(db, 'open-o1', 'b.example', yes)).toMatchObject({ ok: true, answer: 'pending', eventUrl: obj('o1') });
    expect(await claimFromGroupLink(db, 'inconnu', undefined, yes)).toEqual({ ok: false, error: 'not_found' });
    db.update(outing).set({ openLinkEnabled: false }).run();
    expect(await claimFromGroupLink(db, 'open-o1', undefined, yes)).toEqual({ ok: false, error: 'not_found' });
  });
});

describe('Join avec claim (#1822)', () => {
  it('claim perso valide : un inconnu est rattaché à l’invitation puis « je viens » ; claim consommé ; le lien /i marche toujours', async () => {
    mkOuting('o1');
    const inv = mkInvite('o1');
    const r = await claimFromPersonalLink(db, inv.token, undefined, yes);
    if (!r.ok) throw new Error();
    const bob = actor('b.example', 'bob'); // not a friend of the organiser
    await join(bob.actorUrl, 'o1', 'yes', r.claimUrl);
    expect(inv.row()).toMatchObject({ remoteActorId: bob.id, status: 'yes', name: 'Paul', origin: 'personal' });
    expect(log.map((m) => m.t)).toEqual(['join-result', 'event']);
    expect(log[0]).toMatchObject({ accepted: true });
    expect(log[1]).toMatchObject({ verb: 'Update', data: { ext: { yesCount: 1 } } });
    expect(db.select().from(outingClaim).get()).toMatchObject({ usedByActorId: bob.id });
    expect(db.select().from(invitation).all()).toHaveLength(1);
    // Later answers go through the existing path (actor attached), without a claim.
    await join(bob.actorUrl, 'o1', 'maybe', null);
    expect(inv.row().status).toBe('maybe');
    // The /i link stays valid (decision 1): one row, the answer given on one side counts for the other.
    expect(respond(db, inv.token, { status: 'no' })).toMatchObject({ ok: true });
    expect(inv.row()).toMatchObject({ status: 'no', remoteActorId: bob.id });
  });

  it('invitation déjà répondue sans compte : rattachée sans changer la réponse ; traces et photos restent sur la même ligne', async () => {
    mkOuting('o1');
    const answeredAt = new Date('2026-11-01T10:00:00Z');
    const inv = mkInvite('o1', { status: 'yes', respondedAt: answeredAt, comment: 'Je prends la frontale' });
    db.insert(outingRide).values({ outingId: 'o1', invitationId: inv.id, geometry: snap.geometry as never, distanceM: 800 }).run();
    db.insert(outingPhoto).values({ outingId: 'o1', invitationId: inv.id, width: 10, height: 10 } as never).run();
    const r = await claimFromPersonalLink(db, inv.token, undefined, yes);
    if (!r.ok) throw new Error();
    expect(r.answer).toBe('yes');
    const bob = actor('b.example', 'bob');
    await join(bob.actorUrl, 'o1', r.answer as 'yes', r.claimUrl);
    expect(inv.row()).toMatchObject({ remoteActorId: bob.id, status: 'yes', respondedAt: answeredAt, comment: 'Je prends la frontale' });
    expect(countYes(db, 'o1')).toBe(1);
    expect(db.select().from(outingRide).get()?.invitationId).toBe(inv.id);
    expect(db.select().from(outingPhoto).get()?.invitationId).toBe(inv.id);
    expect(log[0]).toMatchObject({ t: 'join-result', accepted: true });
  });

  it('claim de groupe : chaque compte distant a sa propre invitation « remote »', async () => {
    mkOuting('o1');
    const bob = actor('b.example', 'bob');
    const zed = actor('c.example', 'zed');
    for (const who of [bob, zed]) {
      const r = await claimFromGroupLink(db, 'open-o1', undefined, yes);
      if (!r.ok) throw new Error();
      await join(who.actorUrl, 'o1', 'yes', r.claimUrl);
    }
    expect(db.select().from(invitation).all().map((i) => [i.remoteActorId, i.origin, i.status])).toEqual([[bob.id, 'remote', 'yes'], [zed.id, 'remote', 'yes']]);
  });

  it('claim expiré, réutilisé par un autre acteur ou d’une autre sortie : retour à la règle actuelle (silence)', async () => {
    mkOuting('o1');
    mkOuting('o2');
    const bob = actor('b.example', 'bob');
    const zed = actor('c.example', 'zed');
    const old = createClaim(db, { outingId: 'o1', kind: 'group' }, new Date(Date.now() - CLAIM_TTL_MS - 1000));
    await join(bob.actorUrl, 'o1', 'yes', old.url);
    const other = createClaim(db, { outingId: 'o2', kind: 'group' });
    await join(bob.actorUrl, 'o1', 'yes', other.url);
    expect(log).toEqual([]);
    const ok = createClaim(db, { outingId: 'o1', kind: 'group' });
    await join(bob.actorUrl, 'o1', 'yes', ok.url);
    log.length = 0;
    await join(zed.actorUrl, 'o1', 'yes', ok.url); // single use
    expect(log).toEqual([]);
    expect(db.select().from(invitation).all().map((i) => i.remoteActorId)).toEqual([bob.id]);
  });

  it('invitation rattachée à un autre compte distant ou local ⇒ Reject « forbidden », claim gardé', async () => {
    mkOuting('o1');
    const inv = mkInvite('o1');
    const r = await claimFromPersonalLink(db, inv.token, undefined, yes);
    if (!r.ok) throw new Error();
    const paul = actor('b.example', 'paul');
    db.update(invitation).set({ remoteActorId: paul.id }).where(eq(invitation.id, inv.id)).run(); // attached meanwhile
    const bob = actor('b.example', 'bob');
    await join(bob.actorUrl, 'o1', 'yes', r.claimUrl);
    expect(log[0]).toMatchObject({ t: 'join-result', accepted: false, reason: 'forbidden' });
    expect(inv.row().remoteActorId).toBe(paul.id);
    expect(db.select().from(outingClaim).get()?.usedAt).toBeNull();
  });

  it('sortie pleine ⇒ « full », fermée ⇒ « closed », invitation révoquée ⇒ « forbidden » ; jamais consommé ni rattaché', async () => {
    mkOuting('o1', { maxParticipants: 1 });
    mkInvite('o1', { status: 'yes' });
    const inv = mkInvite('o1');
    const bob = actor('b.example', 'bob');
    const r = await claimFromPersonalLink(db, inv.token, undefined, yes);
    if (!r.ok) throw new Error();
    await join(bob.actorUrl, 'o1', 'yes', r.claimUrl);
    expect(log.at(-2)).toMatchObject({ accepted: false, reason: 'full' });
    db.update(outing).set({ startsAt: new Date(Date.now() - 2 * 86_400_000) }).run();
    await join(bob.actorUrl, 'o1', 'maybe', r.claimUrl);
    expect(log.at(-2)).toMatchObject({ accepted: false, reason: 'closed' });
    db.update(outing).set({ startsAt: new Date(Date.now() + 86_400_000) }).run();
    db.update(invitation).set({ revokedAt: new Date() }).where(eq(invitation.id, inv.id)).run();
    await join(bob.actorUrl, 'o1', 'maybe', r.claimUrl);
    expect(log.at(-2)).toMatchObject({ accepted: false, reason: 'forbidden' });
    expect(inv.row().remoteActorId).toBeNull();
    expect(db.select().from(outingClaim).get()?.usedAt).toBeNull();
  });

  it('serveur ou compte bloqué : silence malgré un claim valide', async () => {
    mkOuting('o1');
    const bob = actor('b.example', 'bob');
    const zed = actor('c.example', 'zed');
    blockDomain(db, 'b.example');
    blockActor(db, 'ua', zed.id);
    for (const who of [bob, zed]) await join(who.actorUrl, 'o1', 'yes', createClaim(db, { outingId: 'o1', kind: 'group' }).url);
    expect(log).toEqual([]);
    expect(db.select().from(invitation).all()).toEqual([]);
  });

  it('lien de groupe désactivé entre le claim et la réponse : silence', async () => {
    mkOuting('o1');
    const r = await claimFromGroupLink(db, 'open-o1', undefined, yes);
    if (!r.ok) throw new Error();
    db.update(outing).set({ openLinkEnabled: false }).run();
    await join(actor('b.example', 'bob').actorUrl, 'o1', 'yes', r.claimUrl);
    expect(log).toEqual([]);
  });
});

describe('lecture de l’Event (#1822)', () => {
  it('non publique : avec claim de cette sortie ou acteur signataire rattaché ; adressée à lui seul ; 404 sinon', () => {
    mkOuting('o1');
    mkOuting('o2');
    mkOuting('pub', { visibility: 'public' });
    const bob = actor('b.example', 'bob');
    expect(eventForReader(db, 'o1', {})).toBeNull();
    expect(eventForReader(db, 'o1', { signerUrl: bob.actorUrl })).toBeNull();
    const { code } = createClaim(db, { outingId: 'o1', kind: 'group' });
    expect(eventForReader(db, 'o1', { claim: code, signerUrl: bob.actorUrl })).toMatchObject({ to: [bob.actorUrl], data: { title: 'Sortie o1' } });
    expect(eventForReader(db, 'o1', { claim: code })?.to).toEqual([]);
    expect(eventForReader(db, 'o2', { claim: code })).toBeNull();
    const inv = mkInvite('o2', { remoteActorId: bob.id });
    expect(eventForReader(db, 'o2', { signerUrl: bob.actorUrl })?.to).toEqual([bob.actorUrl]);
    db.update(invitation).set({ revokedAt: new Date() }).where(eq(invitation.id, inv.id)).run();
    expect(eventForReader(db, 'o2', { signerUrl: bob.actorUrl })).toBeNull();
    blockDomain(db, 'b.example');
    expect(eventForReader(db, 'o1', { claim: code, signerUrl: bob.actorUrl })).toBeNull();
    expect(eventForReader(db, 'pub', {})?.to).toEqual(['https://www.w3.org/ns/activitystreams#Public']);
  });
});
