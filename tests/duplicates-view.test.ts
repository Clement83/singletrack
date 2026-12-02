import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb, type Db } from '@/db';
import { accountDuplicate, remoteActor, user } from '@/db/schema';
import { duplicatesForAdmin, duplicatesOf, setDuplicateState } from '@/lib/federation/duplicates';

// Duplicate accounts screens (#1969): owner view, "not me", admin read-only view.
let db: Db;
let current: { id: string; email: string } | null = null;
vi.mock('@/db', async (orig) => ({ ...(await orig<typeof import('@/db')>()), getDb: () => ({ db }) }));
vi.mock('@/lib/current-user', async (orig) => {
  const m = await orig<typeof import('@/lib/current-user')>();
  return { ...m, assertUser: async () => { if (!current) throw new m.UnauthorizedError(); return current; } };
});

beforeEach(() => {
  db = openDb(':memory:').db;
  current = null;
  db.insert(user).values([{ id: 'u1', name: 'Alice', email: 'a@x.test' }, { id: 'u2', name: 'Bob', email: 'b@x.test' }]).run();
  db.insert(remoteActor).values([
    { id: 'r1', actorUrl: 'https://fed2.example/ap/users/alice', handle: 'alice', domain: 'fed2.example', inboxUrl: 'https://fed2.example/i', fetchedAt: new Date() },
    { id: 'r2', actorUrl: 'https://fed3.example/ap/users/ali', handle: 'ali', domain: 'fed3.example', inboxUrl: 'https://fed3.example/i', fetchedAt: new Date() },
  ]).run();
  db.insert(accountDuplicate).values([
    { id: 'd1', userId: 'u1', remoteActorId: 'r1', domain: 'fed2.example', detectedAt: new Date(1000) },
    { id: 'd2', userId: 'u1', remoteActorId: 'r2', domain: 'fed3.example', state: 'linked', detectedAt: new Date(2000) },
  ]).run();
});

describe('duplicates view (#1969)', () => {
  it('lists my matches with server and remote address, none for others', () => {
    expect(duplicatesOf(db, 'u1').map((r) => [r.address, r.domain, r.state])).toEqual([['ali@fed3.example', 'fed3.example', 'linked'], ['alice@fed2.example', 'fed2.example', 'new']]);
    expect(duplicatesOf(db, 'u2')).toEqual([]);
  });

  it('"not me" refuses, stays listed, can be undone; linked and others\' rows are untouchable', () => {
    expect(setDuplicateState(db, 'u1', 'd1', 'refused')).toBe(true);
    expect(duplicatesOf(db, 'u1').find((r) => r.id === 'd1')?.state).toBe('refused');
    expect(setDuplicateState(db, 'u1', 'd1', 'new')).toBe(true);
    expect(setDuplicateState(db, 'u1', 'd2', 'refused')).toBe(false);
    expect(setDuplicateState(db, 'u2', 'd1', 'refused')).toBe(false);
  });

  it('admin sees the accounts with their servers', () => {
    const list = duplicatesForAdmin(db);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ userId: 'u1', name: 'Alice' });
    expect(list[0].rows.map((r) => r.domain).sort()).toEqual(['fed2.example', 'fed3.example']);
  });

  it('API: 401 without session, 422 invalid, 404 for another user, 200 otherwise', async () => {
    const route = await import('@/app/api/profile/duplicates/route');
    const put = (b: unknown) => route.PUT(new Request('http://x/api/profile/duplicates', { method: 'PUT', body: JSON.stringify(b) }));
    expect((await route.GET()).status).toBe(401);
    current = { id: 'u2', email: 'b@x.test' };
    expect(((await (await route.GET()).json()) as { duplicates: unknown[] }).duplicates).toEqual([]);
    expect((await put({ id: 'd1', state: 'refused' })).status).toBe(404);
    expect((await put({ id: 'd1', state: 'x' })).status).toBe(422);
    current = { id: 'u1', email: 'a@x.test' };
    expect((await put({ id: 'd1', state: 'refused' })).status).toBe(200);
  }, 30_000);
});
