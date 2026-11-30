import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb, type Db } from '@/db';
import { contact, user } from '@/db/schema';
import { changeHandle, ensureHandle, hasRemoteFriends } from '@/lib/federation/handle';
import { upsertRemoteActor } from '@/lib/federation/remote-actors';
import {
  followUrl, onAccept, onFollow, onReject, onUndoFollow, parseAddress, parseFriendInput, removeFederated, requestByAddress, respondFederated,
  type Deliver, type FedDeps, type Outbound,
} from '@/lib/federation/friends';
import { areFriends, linkContact, listFriends } from '@/lib/friends';
import { listInvitableFriends } from '@/lib/outings/friend-invites';

/** Two in-memory "servers": one server's delivery calls the other's handlers directly (the network is tested by scripts/federation-two-instances.ts). */
type Server = { db: Db; domain: string; log: Outbound[] };
const servers: Record<string, Server> = {};
const actorUrl = (domain: string, handle: string) => `https://${domain}/ap/users/${handle}`;

function mk(domain: string, name: string, uid: string): Server {
  const { db } = openDb(':memory:');
  db.insert(user).values({ id: uid, name, email: `${uid}@x.test` }).run();
  ensureHandle(db, uid);
  return (servers[domain] = { db, domain, log: [] });
}

const deliverFrom = (from: Server): Deliver => async (handle, to, msg) => {
  from.log.push(msg);
  const url = new URL(to.actorUrl);
  const target = servers[url.host];
  const targetHandle = url.pathname.split('/').pop()!;
  const sender = upsertRemoteActor(target.db, { actorUrl: actorUrl(from.domain, handle), handle, displayName: handle, inboxUrl: `https://${from.domain}/ap/users/${handle}/inbox` });
  const deps = depsFor(target);
  if (msg.t === 'follow') await onFollow(target.db, sender.actorUrl, targetHandle, followUrl(msg.id), deps);
  else if (msg.t === 'accept') onAccept(target.db, sender.actorUrl, msg.followId);
  else if (msg.t === 'reject') onReject(target.db, sender.actorUrl, msg.followId);
  else await onUndoFollow(target.db, sender.actorUrl, targetHandle, deps);
};

const depsFor = (s: Server): FedDeps => ({
  resolve: async ({ handle, domain }) => (servers[domain] && handle !== 'zorro' ? { actorUrl: actorUrl(domain, handle), handle, displayName: handle, inboxUrl: `https://${domain}/ap/users/${handle}/inbox`, sharedInboxUrl: null } : null),
  deliver: deliverFrom(s),
});

let a: Server;
let b: Server;
beforeEach(() => {
  vi.stubEnv('FEDERATION', 'on');
  vi.stubEnv('BETTER_AUTH_URL', 'https://a.example');
  a = mk('a.example', 'Alice', 'ua');
  b = mk('b.example', 'Paul', 'up');
});
afterEach(() => { vi.unstubAllEnvs(); for (const k of Object.keys(servers)) delete servers[k]; });

describe('copains entre serveurs (#1475)', () => {
  it('parseAddress : paul@domaine, @paul@domaine, acct:, casse ; rejette le reste', () => {
    expect(parseAddress(' Paul@VTT.Example.fr ')).toEqual({ handle: 'paul', domain: 'vtt.example.fr' });
    expect(parseAddress('@paul@x.org')).toEqual({ handle: 'paul', domain: 'x.org' });
    expect(parseAddress('acct:paul@x.org:8080')?.domain).toBe('x.org:8080');
    for (const bad of ['paul', 'paul@', '@x.org', 'a b@x.org', 42, null]) expect(parseAddress(bad)).toBeNull();
  });

  it('cycle : demande (Follow) → acceptation (Accept + Follow en retour) → amis des deux côtés', async () => {
    expect(await requestByAddress(a.db, 'ua', 'paul@b.example', depsFor(a))).toEqual({ ok: true });
    expect(a.log.map((m) => m.t)).toEqual(['follow']);
    const out = listFriends(a.db, 'ua').outgoing;
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ userId: null, name: 'paul', remote: { handle: 'paul', domain: 'b.example' } });
    const inc = listFriends(b.db, 'up').incoming;
    expect(inc.map((e) => e.remote?.domain)).toEqual(['a.example']);
    // Only the recipient accepts.
    expect(await respondFederated(a.db, 'ua', out[0].id, 'accept', depsFor(a))).toEqual({ ok: false, error: 'not_found' });

    expect(await respondFederated(b.db, 'up', inc[0].id, 'accept', depsFor(b))).toEqual({ ok: true });
    expect(b.log.map((m) => m.t)).toEqual(['accept', 'follow']);
    expect(listFriends(a.db, 'ua').friends.map((f) => f.remote?.handle)).toEqual(['paul']);
    expect(listFriends(b.db, 'up').friends.map((f) => f.remote?.handle)).toEqual(['alice']);
    expect(listFriends(a.db, 'ua').outgoing).toEqual([]);
    // The Follow back is confirmed by an Accept, without changing anything.
    expect(a.log.map((m) => m.t)).toEqual(['follow', 'accept']);
  });

  it('adresse introuvable : erreur dédiée (#1886), rien créé ; adresse invalide, soi-même et fédération coupée refusés', async () => {
    expect(await requestByAddress(a.db, 'ua', 'zorro@b.example', depsFor(a))).toEqual({ ok: false, error: 'addressNotFound' });
    expect(listFriends(a.db, 'ua').outgoing).toEqual([]);
    expect(a.log).toEqual([]);
    expect(await requestByAddress(a.db, 'ua', 'nimporte', depsFor(a))).toEqual({ ok: false, error: 'invalidAddress' });
    expect(await requestByAddress(a.db, 'ua', 'alice@a.example', depsFor(a))).toEqual({ ok: false, error: 'selfFriend' });
    vi.stubEnv('FEDERATION', 'off');
    expect(await requestByAddress(a.db, 'ua', 'paul@b.example', depsFor(a))).toEqual({ ok: false, error: 'federationOff' });
  });

  it('adresse de ce serveur : copain local, sans réseau', async () => {
    a.db.insert(user).values({ id: 'ub', name: 'Bob', email: 'bob@x.test' }).run();
    ensureHandle(a.db, 'ub');
    expect(await requestByAddress(a.db, 'ua', 'bob@a.example', depsFor(a))).toEqual({ ok: true });
    expect(listFriends(a.db, 'ub').incoming.map((e) => e.userId)).toEqual(['ua']);
    expect(a.log).toEqual([]);
  });

  it('refuser = Reject : la demande disparaît chez le demandeur', async () => {
    await requestByAddress(a.db, 'ua', 'paul@b.example', depsFor(a));
    await respondFederated(b.db, 'up', listFriends(b.db, 'up').incoming[0].id, 'decline', depsFor(b));
    expect(b.log.map((m) => m.t)).toEqual(['reject']);
    expect(listFriends(a.db, 'ua').outgoing).toEqual([]);
    expect(listFriends(b.db, 'up').incoming).toEqual([]);
  });

  it('annuler une demande envoyée = Undo(Follow) : disparaît des deux côtés', async () => {
    await requestByAddress(a.db, 'ua', 'paul@b.example', depsFor(a));
    expect(await removeFederated(a.db, 'ua', listFriends(a.db, 'ua').outgoing[0].id, depsFor(a))).toEqual({ ok: true });
    expect(a.log.map((m) => m.t)).toEqual(['follow', 'undo']);
    expect(listFriends(b.db, 'up').incoming).toEqual([]);
  });

  it('retirer un copain : Undo des deux côtés, carnet délié', async () => {
    await requestByAddress(a.db, 'ua', 'paul@b.example', depsFor(a));
    await respondFederated(b.db, 'up', listFriends(b.db, 'up').incoming[0].id, 'accept', depsFor(b));
    const f = listFriends(a.db, 'ua').friends[0];
    const c = a.db.insert(contact).values({ ownerUserId: 'ua', name: 'Paul' }).returning().get();
    expect(linkContact(a.db, 'ua', c.id, null, f.remote!.actorId)).toEqual({ ok: true });
    expect(a.db.select().from(contact).get()?.remoteActorId).toBe(f.remote!.actorId);

    // Removal on B's side (the one who accepted): Undo of its Follow back; A answers with the Undo of its own.
    b.log.length = 0; a.log.length = 0;
    expect(await removeFederated(b.db, 'up', listFriends(b.db, 'up').friends[0].id, depsFor(b))).toEqual({ ok: true });
    expect(b.log.map((m) => m.t)).toEqual(['undo']);
    expect(a.log.map((m) => m.t)).toEqual(['undo']);
    expect(listFriends(a.db, 'ua').friends).toEqual([]);
    expect(listFriends(b.db, 'up').friends).toEqual([]);
    expect(a.db.select().from(contact).get()?.remoteActorId).toBeNull();
  });

  it('demande croisée (chacun a demandé) = acceptation', async () => {
    // A asks, B has not received it yet: B also asks A before seeing the request.
    await requestByAddress(a.db, 'ua', 'paul@b.example', depsFor(a));
    const inc = listFriends(b.db, 'up').incoming[0];
    expect(inc).toBeTruthy();
    // On B's side, a request from B to A while a request from A is pending counts as acceptance.
    vi.stubEnv('BETTER_AUTH_URL', 'https://b.example'); // the acting "server" is B
    expect(await requestByAddress(b.db, 'up', 'alice@a.example', depsFor(b))).toEqual({ ok: true });
    expect(listFriends(b.db, 'up').friends).toHaveLength(1);
    expect(listFriends(a.db, 'ua').friends).toHaveLength(1);
  });

  it('un Follow rejoué ne crée pas de doublon ; un Follow vers un handle inconnu est ignoré', async () => {
    await requestByAddress(a.db, 'ua', 'paul@b.example', depsFor(a));
    const sender = actorUrl('a.example', 'alice');
    await onFollow(b.db, sender, 'paul', followUrl('x'), depsFor(b));
    await onFollow(b.db, sender, 'inconnu', followUrl('y'), depsFor(b));
    expect(listFriends(b.db, 'up').incoming).toHaveLength(1);
  });

  it('un Accept / Undo d’un acteur étranger ou d’un Follow inconnu ne change rien', async () => {
    await requestByAddress(a.db, 'ua', 'paul@b.example', depsFor(a));
    const id = listFriends(a.db, 'ua').outgoing[0].id;
    upsertRemoteActor(a.db, { actorUrl: actorUrl('evil.example', 'paul'), handle: 'paul', inboxUrl: 'https://evil.example/i' });
    onAccept(a.db, actorUrl('evil.example', 'paul'), followUrl(id));
    onAccept(a.db, actorUrl('b.example', 'paul'), followUrl('inconnu'));
    expect(listFriends(a.db, 'ua').outgoing).toHaveLength(1);
    await onUndoFollow(a.db, actorUrl('evil.example', 'paul'), 'alice', depsFor(a));
    expect(listFriends(a.db, 'ua').outgoing).toHaveLength(1);
  });

  it('une seule notion de copain : liste, carnet, invitables, handle verrouillé', async () => {
    await requestByAddress(a.db, 'ua', 'paul@b.example', depsFor(a));
    expect(hasRemoteFriends(a.db, 'ua')).toBe(true);
    expect(changeHandle(a.db, 'ua', 'alice_vtt')).toEqual({ ok: false, error: 'remote_friends' });
    await respondFederated(b.db, 'up', listFriends(b.db, 'up').incoming[0].id, 'accept', depsFor(b));
    const f = listFriends(a.db, 'ua').friends[0];
    const c = a.db.insert(contact).values({ ownerUserId: 'ua', name: 'Paul' }).returning().get();
    expect(linkContact(a.db, 'ua', c.id, null, 'inconnu')).toEqual({ ok: false, error: 'notFriend' });
    expect(linkContact(a.db, 'ua', c.id, null, f.remote!.actorId)).toEqual({ ok: true });
    expect(linkContact(a.db, 'ua', c.id, null)).toEqual({ ok: true });
    expect(areFriends(a.db, 'ua', 'up')).toBe(false); // not a local account
    // A remote friend has no local account: offered as `remote:<actor>` (ActivityPub invitation, #1476), not locally.
    const o = { id: 'o', ownerId: 'ua', createdBy: 'ua', visibility: 'friends', participantsCanInvite: false, status: 'planned', startsAt: new Date(Date.now() + 864e5) } as never;
    expect(listInvitableFriends(a.db, 'ua', o)).toEqual([{ userId: `remote:${f.remote!.actorId}`, name: 'paul · b.example' }]);
  });
});

describe('parseFriendInput (#1886)', () => {
  it('accepte adresse, @adresse, acct:, espaces et URL de profil', () => {
    const want = { handle: 'paul', domain: 'b.example' };
    for (const v of ['paul@b.example', '@paul@b.example', ' acct:Paul@B.example ', 'paul @ b.example', 'https://b.example/ap/users/paul', 'https://b.example/ap/users/paul/', 'https://b.example/@paul', 'http://B.example/users/paul'])
      expect(parseFriendInput(v)).toEqual(want);
  });
  it('refuse le reste', () => {
    for (const v of ['', 'paul', 'https://b.example/', 'https://b.example/ap/users/paul/inbox', 'ftp://b.example/ap/users/paul', null, 42])
      expect(parseFriendInput(v)).toBeNull();
  });
});
