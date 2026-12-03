import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { openDb, type Db } from '@/db';
import { contact, federationLog, friendship, remoteActor, user } from '@/db/schema';
import { remotePairKey } from '@/lib/friends';
import { onMove, type FreshActor, type MoveReceiveDeps } from '@/lib/federation/move-receive';
import type { Outbound } from '@/lib/federation/friends';

// Receiving a Move (#1970): friends of the old remote account switch to the new one, no duplicate.
const OLD = 'https://fed2.example/ap/users/alice';
const NEW = 'https://fed3.example/ap/users/alice';
let db: Db;
let sent: { to: string; msg: Outbound }[];
let docs: Record<string, FreshActor | null>;
let deps: MoveReceiveDeps;
let clock: number;

const doc = (id: string, o: Partial<FreshActor> = {}): FreshActor => ({ id, handle: 'alice', displayName: null, inboxUrl: `${id}/inbox`, sharedInboxUrl: null, aliases: [], movedTo: null, ...o });
const addActor = (id: string, url: string) => db.insert(remoteActor).values({ id, actorUrl: url, handle: 'alice', domain: new URL(url).host, inboxUrl: `${url}/inbox`, fetchedAt: new Date() }).run();
const befriend = (userId: string, actorId: string, status: 'accepted' | 'pending' = 'accepted') =>
  db.insert(friendship).values({ requesterId: userId, remoteActorId: actorId, pairKey: remotePairKey(userId, actorId), status }).run();
const rows = () => db.select().from(friendship).all();

beforeEach(() => {
  vi.stubEnv('FEDERATION', 'on');
  vi.stubEnv('PUBLIC_URL', 'https://fed1.example');
  vi.stubEnv('BETTER_AUTH_URL', 'https://fed1.example');
  db = openDb(':memory:').db;
  db.insert(user).values([
    { id: 'u1', name: 'Paul', email: 'p@x.test', handle: 'paul' },
    { id: 'u2', name: 'Zoe', email: 'z@x.test', handle: 'zoe' },
  ]).run();
  addActor('old', OLD);
  sent = []; clock = Date.UTC(2026, 11, 1);
  docs = { [NEW]: doc(NEW, { aliases: [OLD] }), [OLD]: doc(OLD, { movedTo: NEW }) };
  deps = {
    resolve: async () => null,
    deliver: async (_h, to, msg) => { sent.push({ to: to.actorUrl, msg }); },
    fetchActor: async (u) => docs[u] ?? null,
    now: () => new Date(clock),
  };
});
afterEach(() => vi.unstubAllEnvs());

describe('received Move towards this server (#2019)', () => {
  const LOCAL = 'https://fed1.example/ap/users/mia';
  beforeEach(() => {
    db.insert(user).values({ id: 'u3', name: 'Mia', email: 'm@x.test', handle: 'mia' }).run();
    docs[LOCAL] = doc(LOCAL, { aliases: [OLD] });
    docs[OLD] = doc(OLD, { movedTo: LOCAL });
  });
  it('turns the friendship into a local one, sends only the Undo, caches no local actor', async () => {
    befriend('u1', 'old');
    expect(await onMove(db, OLD, LOCAL, deps)).toEqual({ ok: true, moved: 1, merged: 0 });
    const f = rows()[0];
    expect(f.remoteActorId).toBeNull();
    expect(f.status).toBe('accepted');
    expect([f.requesterId, f.addresseeId].sort()).toEqual(['u1', 'u3']);
    expect(sent.map((s) => s.msg.t)).toEqual(['undo']);
    expect(db.select().from(remoteActor).where(eq(remoteActor.actorUrl, LOCAL)).get()).toBeUndefined();
  });
  it('merges when already local friends', async () => {
    befriend('u1', 'old');
    db.insert(friendship).values({ requesterId: 'u1', addresseeId: 'u3', pairKey: [ 'u1', 'u3' ].sort().join(':'), status: 'accepted' }).run();
    expect(await onMove(db, OLD, LOCAL, deps)).toEqual({ ok: true, moved: 0, merged: 1 });
    expect(rows()).toHaveLength(1);
  });
});

describe('received Move', () => {
  it('repoints every local friend of the old actor to the new one, Follow to the new, Undo to the old', async () => {
    befriend('u1', 'old'); befriend('u2', 'old');
    const r = await onMove(db, OLD, NEW, deps);
    expect(r).toEqual({ ok: true, moved: 2, merged: 0 });
    const main = db.select().from(remoteActor).where(eq(remoteActor.actorUrl, NEW)).get()!;
    expect(rows().map((f) => f.remoteActorId)).toEqual([main.id, main.id]);
    expect(rows().every((f) => f.status === 'accepted')).toBe(true);
    expect(sent.filter((s) => s.msg.t === 'undo').map((s) => s.to)).toEqual([OLD, OLD]);
    expect(sent.filter((s) => s.msg.t === 'follow').map((s) => s.to)).toEqual([NEW, NEW]);
    expect(db.select().from(remoteActor).where(eq(remoteActor.id, 'old')).get()!.movedTo).toBe(NEW);
  });

  it('merges without duplicate when already a friend of the new account', async () => {
    befriend('u1', 'old');
    const first = await onMove(db, OLD, NEW, deps); // creates the main actor row
    expect(first.ok).toBe(true);
    const main = db.select().from(remoteActor).where(eq(remoteActor.actorUrl, NEW)).get()!;
    // second old account situation: friendship with both
    db.delete(friendship).run();
    db.update(remoteActor).set({ movedAt: null, movedTo: null }).where(eq(remoteActor.id, 'old')).run();
    befriend('u1', 'old'); befriend('u1', main.id);
    db.insert(contact).values({ id: 'c1', ownerUserId: 'u1', name: 'Alice', remoteActorId: 'old' }).run();
    sent = [];
    expect(await onMove(db, OLD, NEW, deps)).toEqual({ ok: true, moved: 0, merged: 1 });
    expect(rows()).toHaveLength(1);
    expect(rows()[0].remoteActorId).toBe(main.id);
    expect(sent.map((s) => s.msg.t)).toEqual(['undo']); // no new Follow
    expect(db.select().from(contact).get()!.remoteActorId).toBe(main.id);
  });

  it('ignores and logs a Move whose target lacks the alias', async () => {
    befriend('u1', 'old');
    docs[NEW] = doc(NEW, { aliases: [] });
    expect(await onMove(db, OLD, NEW, deps)).toEqual({ ok: false, reason: 'no-alias' });
    expect(rows()[0].remoteActorId).toBe('old');
    expect(sent).toEqual([]);
    expect(db.select().from(federationLog).all().map((l) => l.reason)).toEqual(['move_invalid']);
  });

  it('ignores a Move when the old actor does not point to the target', async () => {
    befriend('u1', 'old');
    docs[OLD] = doc(OLD, { movedTo: null });
    expect(await onMove(db, OLD, NEW, deps)).toEqual({ ok: false, reason: 'no-moved-to' });
    expect(rows()[0].remoteActorId).toBe('old');
  });

  it('ignores a repeated Move', async () => {
    befriend('u1', 'old');
    await onMove(db, OLD, NEW, deps);
    sent = [];
    expect(await onMove(db, OLD, NEW, deps)).toEqual({ ok: false, reason: 'repeat' });
    expect(sent).toEqual([]);
  });

  it('throttles a server that moves too many accounts in a day', async () => {
    let last;
    for (let i = 0; i < 12; i++) {
      const o = `https://fed9.example/ap/users/a${i}`, n = `https://fed3.example/ap/users/a${i}`;
      addActor(`o${i}`, o);
      docs[o] = doc(o, { movedTo: n }); docs[n] = doc(n, { aliases: [o] });
      last = await onMove(db, o, n, deps);
    }
    expect(last).toEqual({ ok: false, reason: 'rate_limit' });
  });

  it('refuses an http or missing target and an unknown sender', async () => {
    expect(await onMove(db, OLD, 'http://fed3.example/ap/users/alice', deps)).toEqual({ ok: false, reason: 'target' });
    expect(await onMove(db, OLD, null, deps)).toEqual({ ok: false, reason: 'target' });
    expect(await onMove(db, 'https://nobody.example/u', NEW, deps)).toEqual({ ok: false, reason: 'unknown' });
  });
});
