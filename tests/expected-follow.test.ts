import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { openDb, type Db } from '@/db';
import { accountAlias, accountImport, expectedFollow, friendship, user } from '@/db/schema';
import { ensureHandle } from '@/lib/federation/handle';
import { upsertRemoteActor } from '@/lib/federation/remote-actors';
import { addExpectedFollow, followUrl, onFollow, purgeExpectedFollows, EXPECTED_FOLLOW_DAYS, type FedDeps, type Outbound } from '@/lib/federation/friends';
import { runImport, type ImportDeps } from '@/lib/federation/import';

// Friends of the moved account are accepted automatically on the main account (#1975).
const OLD = 'https://old.example/ap/users/alice';
const PAUL = 'https://b.example/ap/users/paul';
const EVE = 'https://evil.example/ap/users/eve';
let db: Db;
let sent: Outbound[];
let handle: string;
const fed = (): FedDeps => ({ resolve: async () => null, deliver: async (_h, _to, msg) => { sent.push(msg); } });
const actor = (url: string) => upsertRemoteActor(db, { actorUrl: url, handle: url.split('/').pop()!, displayName: null, inboxUrl: `${url}/inbox` });

beforeEach(() => {
  vi.stubEnv('FEDERATION', 'on');
  vi.stubEnv('FEDERATION_KEY_ENC', Buffer.alloc(32, 3).toString('base64'));
  vi.stubEnv('PUBLIC_URL', 'https://main.example');
  vi.stubEnv('BETTER_AUTH_URL', 'https://main.example');
  db = openDb(':memory:').db;
  sent = [];
  db.insert(user).values({ id: 'm1', name: 'Alice', email: 'a@main.test' }).run();
  handle = ensureHandle(db, 'm1')!;
});
afterEach(() => vi.unstubAllEnvs());

const rows = () => db.select().from(friendship).all();

describe('expected_follow (#1975)', () => {
  it('accepts at once the Follow of an expected actor and confirms it', async () => {
    addExpectedFollow(db, 'm1', PAUL, OLD, new Date());
    const p = actor(PAUL);
    await onFollow(db, PAUL, handle, followUrl('f1'), fed());
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toMatchObject({ status: 'accepted', remoteActorId: p.id });
    expect(sent).toEqual([{ t: 'accept', followId: followUrl('f1') }]);
    expect(db.select().from(expectedFollow).all()).toHaveLength(0); // single use
  });

  it('leaves a stranger as a normal pending request', async () => {
    addExpectedFollow(db, 'm1', PAUL, OLD, new Date());
    actor(EVE);
    await onFollow(db, EVE, handle, followUrl('f2'), fed());
    expect(rows()[0].status).toBe('pending');
    expect(sent).toEqual([]);
    expect(db.select().from(expectedFollow).all()).toHaveLength(1);
  });

  it('does not match another account of the same server', async () => {
    addExpectedFollow(db, 'm1', PAUL, OLD, new Date());
    actor('https://b.example/ap/users/paul2');
    await onFollow(db, 'https://b.example/ap/users/paul2', handle, followUrl('f3'), fed());
    expect(rows()[0].status).toBe('pending');
  });

  it('ignores an expired entry and purges it', async () => {
    addExpectedFollow(db, 'm1', PAUL, OLD, new Date(Date.now() - (EXPECTED_FOLLOW_DAYS + 1) * 86_400_000));
    actor(PAUL);
    await onFollow(db, PAUL, handle, followUrl('f4'), fed());
    expect(rows()[0].status).toBe('pending');
    expect(purgeExpectedFollows(db)).toBe(1);
  });

  it('import reads the friends list, and accepts a request that arrived first', async () => {
    actor(PAUL);
    await onFollow(db, PAUL, handle, followUrl('early'), fed()); // before the import: pending
    expect(rows()[0].status).toBe('pending');
    db.insert(accountAlias).values({ userId: 'm1', actorUrl: OLD, address: 'alice@old.example' }).run();
    const job = db.insert(accountImport).values({ userId: 'm1', sourceActorUrl: OLD, exportUrl: 'https://old.example/ap/export/alice' }).returning().get();
    const page = (items: unknown[]) => ({ status: 200, json: { items, next: null } });
    const d: ImportDeps = {
      get: async (_h, url) => url.endsWith('/alice')
        ? { status: 200, json: { collections: { friends: { count: 3 } } } }
        : url.endsWith('/friends') ? page([{ id: 'a', kind: 'friend', actor: PAUL }, { id: 'b', kind: 'friend', actor: 'http://insecure.example/ap/users/x' }, { id: 'c', kind: 'friend', actor: 'https://c.example/ap/users/zed' }])
          : page([]),
      fetchActor: async () => null, freeBytes: () => Number.MAX_SAFE_INTEGER, sleep: async () => {}, now: () => new Date(),
    };
    // acceptPendingExpected uses the default (network) deps: no-op delivery is fine here, the state change is what matters.
    await runImport(db, job.id, d);
    expect(db.select().from(accountImport).where(eq(accountImport.id, job.id)).get()!.status).toBe('done');
    expect(rows()[0].status).toBe('accepted');
    expect(db.select().from(expectedFollow).all().map((e) => e.actorUrl)).toEqual(['https://c.example/ap/users/zed']);
  });
});
