import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { openDb, type Db } from '@/db';
import { friendship, remoteActor, user } from '@/db/schema';
import { remotePairKey, pairKey } from '@/lib/friends';
import { cancelMove, confirmMove, moveState, startMove, type MoveDeps } from '@/lib/federation/move';
import type { MailMessage } from '@/lib/mail';
import type { Outbound } from '@/lib/federation/friends';

// Account merge, step 2 (#1968): Move from the old account, double proof, local friends repointed, cancel.
let db: Db;
let mails: MailMessage[];
let sent: { to: string; msg: Outbound }[];
let clock: number;
let mainAliases: string[] | null;
let deps: MoveDeps;

beforeEach(() => {
  vi.stubEnv('FEDERATION', 'on');
  vi.stubEnv('PUBLIC_URL', 'https://old.example');
  vi.stubEnv('BETTER_AUTH_URL', 'https://old.example');
  db = openDb(':memory:').db;
  db.insert(user).values([
    { id: 'u1', name: 'Alice', email: 'alice@x.test', handle: 'alice' },
    { id: 'u2', name: 'Bob', email: 'bob@x.test', handle: 'bob' },
  ]).run();
  mails = []; sent = []; clock = Date.UTC(2026, 11, 1); mainAliases = ['https://old.example/ap/users/alice'];
  deps = {
    resolve: async ({ handle, domain }) => (handle === 'zorro' ? null : { actorUrl: `https://${domain}/ap/users/${handle}`, handle, displayName: null, inboxUrl: `https://${domain}/ap/users/${handle}/inbox`, sharedInboxUrl: null }),
    deliver: async (_h, to, msg) => { sent.push({ to: to.actorUrl, msg }); },
    fetchAliases: async () => mainAliases,
    mailer: async (m) => { mails.push(m); },
    now: () => new Date(clock),
  };
});
afterEach(() => vi.unstubAllEnvs());

const flush = () => new Promise((r) => setTimeout(r, 0));
const codeOf = async () => { await flush(); return /\b(\d{6})\b/.exec(mails.at(-1)!.text)![1]; };
const addRemoteFriend = (id: string, url: string, status: 'accepted' | 'pending' = 'accepted') => {
  db.insert(remoteActor).values({ id, actorUrl: url, handle: id, domain: new URL(url).host, inboxUrl: `${url}/inbox`, fetchedAt: new Date() }).run();
  db.insert(friendship).values({ requesterId: 'u1', remoteActorId: id, pairKey: remotePairKey('u1', id), status }).run();
};

describe('move of the old account', () => {
  it('refuses without the alias on the main account, and without the code', async () => {
    mainAliases = [];
    expect(await startMove(db, 'u1', 'alice@new.example', deps)).toEqual({ ok: false, error: 'moveNoAlias' });
    mainAliases = null;
    expect(await startMove(db, 'u1', 'alice@new.example', deps)).toEqual({ ok: false, error: 'moveNoAlias' });
    expect(await confirmMove(db, 'u1', '123456', deps)).toEqual({ ok: false, error: 'aliasCodeInvalid' });
    expect(moveState(db, 'u1').movedTo).toBeNull();
  });

  it('refuses a wrong code, the own server, a blocked or unknown address', async () => {
    expect((await startMove(db, 'u1', 'alice@old.example', deps))).toEqual({ ok: false, error: 'aliasOwnServer' });
    expect((await startMove(db, 'u1', 'zorro@new.example', deps))).toEqual({ ok: false, error: 'addressNotFound' });
    expect((await startMove(db, 'u1', 'alice@new.example', deps)).ok).toBe(true);
    const code = await codeOf();
    expect((await confirmMove(db, 'u1', code === '000000' ? '000001' : '000000', deps)).ok).toBe(false);
    expect(moveState(db, 'u1').movedTo).toBeNull();
  });

  it('moves: movedTo set, Move sent to every remote friend, alias rechecked at confirmation', async () => {
    addRemoteFriend('r1', 'https://far.example/ap/users/carl');
    addRemoteFriend('r2', 'https://far2.example/ap/users/dan', 'pending');
    await startMove(db, 'u1', 'alice@new.example', deps);
    const code = await codeOf();
    mainAliases = []; // alias removed meanwhile
    expect(await confirmMove(db, 'u1', code, deps)).toEqual({ ok: false, error: 'moveNoAlias' });
    mainAliases = ['https://old.example/ap/users/alice'];
    expect(await confirmMove(db, 'u1', code, deps)).toEqual({ ok: true, address: 'alice@new.example' });
    expect(moveState(db, 'u1').movedTo).toBe('https://new.example/ap/users/alice');
    expect(sent.filter((s) => s.msg.t === 'move').map((s) => s.to).sort()).toEqual(['https://far.example/ap/users/carl', 'https://far2.example/ap/users/dan']);
    expect(sent[0]!.msg).toEqual({ t: 'move', target: 'https://new.example/ap/users/alice' });
  });

  it('repoints local friends to the main account, without duplicates', async () => {
    db.insert(user).values({ id: 'u3', name: 'Cleo', email: 'c@x.test', handle: 'cleo' }).run();
    db.insert(friendship).values([
      { requesterId: 'u1', addresseeId: 'u2', pairKey: pairKey('u1', 'u2'), status: 'accepted' },
      { requesterId: 'u3', addresseeId: 'u1', pairKey: pairKey('u1', 'u3'), status: 'accepted' },
    ]).run();
    // Cleo is already a friend of the main account.
    db.insert(remoteActor).values({ id: 'main', actorUrl: 'https://new.example/ap/users/alice', handle: 'alice', domain: 'new.example', inboxUrl: 'https://new.example/ap/users/alice/inbox', fetchedAt: new Date() }).run();
    db.insert(friendship).values({ requesterId: 'u3', remoteActorId: 'main', pairKey: remotePairKey('u3', 'main'), status: 'accepted' }).run();
    await startMove(db, 'u1', 'alice@new.example', deps);
    expect((await confirmMove(db, 'u1', await codeOf(), deps)).ok).toBe(true);
    const rows = db.select().from(friendship).all();
    expect(rows.some((f) => f.pairKey === pairKey('u1', 'u2') || f.pairKey === pairKey('u1', 'u3'))).toBe(false);
    expect(rows.filter((f) => f.remoteActorId === 'main' && f.requesterId === 'u3')).toHaveLength(1);
    const bob = rows.filter((f) => f.requesterId === 'u2');
    expect(bob).toHaveLength(1);
    expect(bob[0]).toMatchObject({ status: 'accepted' });
    expect(sent.filter((s) => s.msg.t === 'follow')).toHaveLength(1); // Bob only
  });

  it('cancels, keeps the 30-day cooldown, refuses a second move before it ends', async () => {
    await startMove(db, 'u1', 'alice@new.example', deps);
    await confirmMove(db, 'u1', await codeOf(), deps);
    expect((await startMove(db, 'u1', 'alice@new.example', deps))).toEqual({ ok: false, error: 'alreadyMoved' });
    expect(cancelMove(db, 'u1')).toEqual({ ok: true });
    expect(moveState(db, 'u1').movedTo).toBeNull();
    expect(cancelMove(db, 'u1')).toEqual({ ok: false, error: 'notMoved' });
    clock += 29 * 86_400_000;
    expect((await startMove(db, 'u1', 'alice@new.example', deps))).toEqual({ ok: false, error: 'moveCooldown' });
    clock += 2 * 86_400_000;
    expect((await startMove(db, 'u1', 'alice@new.example', deps)).ok).toBe(true);
    expect(db.select().from(user).where(eq(user.id, 'u1')).get()!.movedTo).toBeNull();
  });
});
