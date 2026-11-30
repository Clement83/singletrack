import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { openDb, type Db } from '@/db';
import { remoteOuting, remoteResponse, user } from '@/db/schema';
import { ensureHandle, isReservedHandle } from '@/lib/federation/handle';
import { blockDomain } from '@/lib/federation/moderation';
import { joinFromLink, normalizeLinkInput, parseOutingLink, resolveJoinTarget, type FromLinkDeps, type JoinLinkDeps } from '@/lib/federation/join-link';
import { onJoinResult, respondRemote, type EventData, type OutingMsg } from '@/lib/federation/outings';
import { safeNext } from '@/lib/safe-next';

/** Guest's server side of joining from a link (#1823). Organiser's server simulated by `fetchEvent` / `lookupActor`. */
let db: Db;
const log: OutingMsg[] = [];
const fetched: string[] = [];
const URI = 'https://a.example/ap/outings/o1';
const CLAIM = 'https://a.example/ap/claims/CODE123';
const ACTOR = 'https://a.example/ap/users/alice';
const data: EventData = {
  objectUrl: URI, actorUrl: ACTOR, title: 'Sortie', description: null, startsAt: new Date(Date.now() + 7 * 86_400_000), lat: 43, lon: 6, label: null,
  ext: { v: 1, level: 'sportif', ebike: 'yes', visibility: 'invite', maxParticipants: null, yesCount: 0, status: 'planned', track: null },
};
let event: EventData | 'gone' | null = data;
const deps: JoinLinkDeps = {
  deliver: async (_h, _to, m) => { log.push(m); },
  fetchEvent: async (_h, url) => { fetched.push(url); return event; },
  lookupActor: async (actorUrl) => ({ actorUrl, handle: 'alice', displayName: 'Alice', inboxUrl: `${actorUrl}/inbox`, sharedInboxUrl: null }),
};
const run = (uri: unknown = URI, claim: unknown = CLAIM, answer: unknown = null) => resolveJoinTarget(db, 'ub', uri, claim, answer, deps);

beforeEach(() => {
  vi.stubEnv('FEDERATION', 'on');
  vi.stubEnv('BETTER_AUTH_URL', 'https://b.example');
  db = openDb(':memory:').db;
  db.insert(user).values({ id: 'ub', name: 'Bob', email: 'ub@x.test' }).run();
  ensureHandle(db, 'ub');
  log.length = 0; fetched.length = 0; event = data;
});
afterEach(() => { vi.unstubAllEnvs(); });

describe('resolveJoinTarget (#1823)', () => {
  it('sans claim (sortie publique de la carte, #1824) : Event lu sans ?claim=, pas de claim stocké', async () => {
    const r = await run(URI, null);
    expect(r.ok).toBe(true);
    expect(fetched).toEqual([URI]);
    expect(db.select().from(remoteResponse).get()?.claimUrl).toBeNull();
  });

  it('refuses an invalid URI, another host, a private address, an http URL, my own server', async () => {
    for (const [u, c] of [['nope', CLAIM], [URI, 'x'], [URI, 'https://evil.example/ap/claims/C'], ['http://a.example/ap/outings/o1', 'http://a.example/ap/claims/C'],
      ['https://127.0.0.1/ap/outings/o1', 'https://127.0.0.1/ap/claims/C'], ['https://192.168.1.2/o', 'https://192.168.1.2/c'], ['https://b.example/ap/outings/o1', 'https://b.example/ap/claims/C']] as const) {
      expect((await run(u, c)).ok, `${u} ${c}`).toBe(false);
    }
    expect(await run(URI, 'https://evil.example/ap/claims/C')).toEqual({ ok: false, error: 'sameHostRequired' });
    expect(fetched).toHaveLength(0);
  });

  it('refuses a blocked server and federation off', async () => {
    blockDomain(db, 'a.example');
    expect(await run()).toEqual({ ok: false, error: 'blocked' });
    vi.stubEnv('FEDERATION', 'off');
    expect(await run()).toEqual({ ok: false, error: 'federationOff' });
  });

  it('reads the Event with the claim, caches it and creates a pending response with the claim', async () => {
    const r = await run();
    expect(r.ok).toBe(true);
    expect(fetched).toEqual([`${URI}?claim=CODE123`]);
    const resp = db.select().from(remoteResponse).get()!;
    expect(resp).toMatchObject({ userId: 'ub', answer: 'pending', state: 'none', claimUrl: CLAIM });
    expect(db.select().from(remoteOuting).get()!.objectUrl).toBe(URI);
    expect(log).toHaveLength(0);
  });

  it('is idempotent: a second call does not fetch nor duplicate', async () => {
    const a = await run(); const b = await run();
    expect(a).toEqual(b);
    expect(fetched).toHaveLength(1);
    expect(db.select().from(remoteResponse).all()).toHaveLength(1);
  });

  it('expired claim ⇒ expired, unreadable Event ⇒ unreadable, Event of another host or another URI ⇒ unreadable', async () => {
    event = 'gone'; expect(await run()).toEqual({ ok: false, error: 'expired' });
    event = null; expect(await run()).toEqual({ ok: false, error: 'unreadable' });
    event = { ...data, actorUrl: 'https://evil.example/ap/users/x' }; expect(await run()).toEqual({ ok: false, error: 'unreadable' });
    event = { ...data, objectUrl: 'https://a.example/ap/outings/other' }; expect(await run()).toEqual({ ok: false, error: 'unreadable' });
    expect(db.select().from(remoteResponse).all()).toHaveLength(0);
  });

  it('answer already given on A: sent at once with the claim as instrument', async () => {
    const r = await run(URI, CLAIM, 'yes');
    expect(r.ok).toBe(true);
    const resp = db.select().from(remoteResponse).get()!;
    expect(resp).toMatchObject({ answer: 'yes', state: 'sent' });
    expect(log).toEqual([expect.objectContaining({ t: 'join', answer: 'yes', claimUrl: CLAIM, objectUrl: URI })]);
  });

  it('respondRemote carries the claim; the Accept clears it', async () => {
    const r = await run();
    if (!r.ok) throw new Error('join failed');
    await respondRemote(db, 'ub', r.id, 'maybe', deps);
    expect(log[0]).toMatchObject({ t: 'join', answer: 'maybe', claimUrl: CLAIM });
    const joinId = db.select().from(remoteResponse).get()!.joinId!;
    expect(onJoinResult(db, ACTOR, `https://b.example/ap/joins/${joinId}`, false, 'full')).toBe(true);
    expect(db.select().from(remoteResponse).get()!.claimUrl).toBe(CLAIM); // refused: the claim stays
    await respondRemote(db, 'ub', r.id, 'yes', deps);
    const j2 = db.select().from(remoteResponse).get()!.joinId!;
    onJoinResult(db, ACTOR, `https://b.example/ap/joins/${j2}`, true, null);
    expect(db.select().from(remoteResponse).where(eq(remoteResponse.userId, 'ub')).get()!.claimUrl).toBeNull();
  });
});

describe('safeNext /rejoindre and reserved handle (#1823)', () => {
  const q = (o: Record<string, string>) => `/rejoindre?${new URLSearchParams(o).toString()}`;
  it('accepts exactly uri + claim [+ answer]', () => {
    const v = q({ uri: URI, claim: CLAIM });
    expect(safeNext(v)).toBe(v);
    expect(safeNext(q({ uri: URI, claim: CLAIM, answer: 'yes' }))).toBe(q({ uri: URI, claim: CLAIM, answer: 'yes' }));
  });
  it('accepts uri alone: public outing of the map (#1824)', () => { expect(safeNext(q({ uri: URI }))).toBe(q({ uri: URI })); });
  it('rejects the rest', () => {
    expect(safeNext(q({ uri: URI, claim: '' }))).toBeUndefined();
    expect(safeNext(q({ uri: URI, claim: CLAIM, answer: 'x' }))).toBeUndefined();
    expect(safeNext(q({ uri: URI, claim: CLAIM, extra: '1' }))).toBeUndefined();
    expect(safeNext(q({ uri: 'javascript:alert(1)', claim: CLAIM }))).toBeUndefined();
    expect(safeNext(q({ uri: 'https://a.example/' + 'x'.repeat(500), claim: CLAIM }))).toBeUndefined();
    expect(safeNext(`/rejoindre?uri=${URI}&uri=${URI}&claim=${CLAIM}`)).toBeUndefined();
    expect(safeNext('/rejoindre')).toBeUndefined();
  });
  it('rejoindre is a reserved handle', () => { expect(isReservedHandle('rejoindre')).toBe(true); });
});

describe('parseOutingLink / joinFromLink (#1825)', () => {
  const TOK = 'A'.repeat(43);
  it('reconnaît les formes, rejette les pièges', () => {
    expect(parseOutingLink(`https://a.example/i/${TOK}`)).toMatchObject({ kind: 'personal', token: TOK, host: 'a.example' });
    expect(parseOutingLink(`https://a.example/s/${TOK}/join`)).toMatchObject({ kind: 'group', openToken: TOK });
    expect(parseOutingLink('https://a.example/?o=o1')).toMatchObject({ kind: 'public', outingId: 'o1' });
    expect(parseOutingLink('https://a.example/sorties/o1')).toMatchObject({ kind: 'public', outingId: 'o1' });
    expect(parseOutingLink('https://a.example:8443/sorties/o1')).toMatchObject({ host: 'a.example:8443' });
    for (const bad of ['javascript:alert(1)', 'http://a.example/sorties/o1', `https://u:p@a.example/i/${TOK}`, 'https://a.example/i/court', 'https://a.example/autre', 'https://localhost/sorties/o1', 'https://10.0.0.1/sorties/o1', 42, null])
      expect(parseOutingLink(bad)).toBeNull();
  });
  it('saisie libre (#1879) : jeton seul, lien sans schéma, espaces ignorés', () => {
    expect(normalizeLinkInput(`  ${TOK}\n`)).toEqual({ token: TOK });
    expect(normalizeLinkInput(`b.example/i/${TOK}`)).toEqual({ link: `https://b.example/i/${TOK}` });
    expect(normalizeLinkInput(`\n https://b.example/i/${TOK} \n`)).toEqual({ link: `https://b.example/i/${TOK}` });
    expect(parseOutingLink(`https://b.example/i/${TOK}`)).not.toBeNull();
    for (const bad of ['', '   ', 'deux mots', 'court', 42, null]) {
      const r = normalizeLinkInput(bad);
      expect(r === null || 'link' in r).toBe(true);
    }
    expect(normalizeLinkInput('')).toBeNull();
  });
  const posts: string[] = [];
  let claimRes: { status: number; body: Record<string, unknown> | null } | null;
  let supported = true;
  const fdeps: Partial<FromLinkDeps> = { ...deps, supports: async () => supported, postClaim: async (u) => { posts.push(u); return claimRes; } };
  beforeEach(() => { posts.length = 0; supported = true; claimRes = { status: 201, body: { claimUrl: CLAIM, eventUrl: URI, answer: 'yes' } }; });

  it('fédération coupée : lien local accepté, lien distant ⇒ federationOff', async () => {
    vi.stubEnv('FEDERATION', 'off');
    expect(await joinFromLink(db, 'ub', `https://b.example/i/${TOK}`, fdeps)).toEqual({ ok: true, redirect: `/i/${TOK}` });
    expect(await joinFromLink(db, 'ub', `https://a.example/i/${TOK}`, fdeps)).toEqual({ ok: false, error: 'federationOff' });
    expect(posts).toEqual([]);
    vi.stubEnv('FEDERATION', 'on');
  });

  it('lien de ce serveur : redirection locale, aucun appel', async () => {
    expect(await joinFromLink(db, 'ub', `https://b.example/i/${TOK}`, fdeps)).toEqual({ ok: true, redirect: `/i/${TOK}` });
    expect(posts).toEqual([]);
  });
  it('jeton seul inconnu ⇒ linkUnknown, sans appel réseau', async () => {
    expect(await joinFromLink(db, 'ub', TOK, fdeps)).toEqual({ ok: false, error: 'linkUnknown' });
    expect(posts).toEqual([]);
  });
  it('lien inconnu / serveur incompatible', async () => {
    expect(await joinFromLink(db, 'ub', 'https://a.example/x', fdeps)).toEqual({ ok: false, error: 'linkUnknown' });
    supported = false;
    expect(await joinFromLink(db, 'ub', `https://a.example/i/${TOK}`, fdeps)).toEqual({ ok: false, error: 'remoteServerUnsupported' });
  });
  it('lien perso déjà répondu yes : rattaché avec sa réponse, sans nouvelle question', async () => {
    const r = await joinFromLink(db, 'ub', `https://a.example/i/${TOK}`, fdeps);
    expect(r.ok && r.redirect.startsWith('/sorties/distante/')).toBe(true);
    expect(posts).toEqual([`https://a.example/api/i/${TOK}/remote-claim`]);
    expect(db.select().from(remoteResponse).get()?.answer).toBe('yes');
  });
  it('erreurs de l’autre serveur et sortie publique', async () => {
    claimRes = { status: 409, body: { error: 'alreadyClaimed' } };
    expect(await joinFromLink(db, 'ub', `https://a.example/i/${TOK}`, fdeps)).toEqual({ ok: false, error: 'alreadyClaimed' });
    claimRes = { status: 410, body: null };
    expect(await joinFromLink(db, 'ub', `https://a.example/s/${TOK}/join`, fdeps)).toEqual({ ok: false, error: 'revoked' });
    const r = await joinFromLink(db, 'ub', 'https://a.example/ap-ignored/../sorties/o1', fdeps);
    expect(r.ok).toBe(true);
    expect(fetched.at(-1)).toBe(URI);
  });
  it('aucun token dans les logs', async () => {
    const spies = (['log', 'info', 'warn', 'error'] as const).map((k) => vi.spyOn(console, k).mockImplementation(() => {}));
    await joinFromLink(db, 'ub', `https://a.example/i/${TOK}`, fdeps);
    expect(spies.flatMap((x) => x.mock.calls).join(' ')).not.toContain(TOK);
    spies.forEach((x) => x.mockRestore());
  });
});
