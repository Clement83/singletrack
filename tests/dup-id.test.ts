import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { PropertyValue } from '@fedify/vocab';
import { openDb, type Db } from '@/db';
import { accountDuplicate, remoteActor, user } from '@/db/schema';
import { backfillDupIds, computeDupId, dupIdAttachments, DUP_ID_FEATURE, ensureDupId, listDuplicates, normalizeEmail, onRemoteDupId, readDupId } from '@/lib/federation/dup-id';

// Duplicate-account id (#1966): slow hash of the normalised email, shared only with singletrack servers.
let db: Db;
beforeEach(() => {
  vi.stubEnv('FEDERATION', 'on');
  vi.stubEnv('PUBLIC_URL', 'https://fed1.example');
  vi.stubEnv('BETTER_AUTH_URL', 'https://fed1.example');
  db = openDb(':memory:').db;
  db.insert(user).values([{ id: 'u1', name: 'Alice', email: 'Alice@X.test' }, { id: 'u2', name: 'Bob', email: 'bob@x.test' }]).run();
  db.insert(remoteActor).values({ id: 'r1', actorUrl: 'https://fed2.example/ap/users/alice', handle: 'alice', domain: 'fed2.example', inboxUrl: 'https://fed2.example/inbox', fetchedAt: new Date() }).run();
});
afterEach(() => vi.unstubAllEnvs());

describe('dup id', () => {
  it('normalises case and whitespace; hash is stable and hides the email', async () => {
    expect(normalizeEmail(' Alice@X.test ')).toBe('alice@x.test');
    const a = await computeDupId('Alice@X.test');
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(await computeDupId(' alice@x.TEST')).toBe(a);
    expect(await computeDupId('bob@x.test')).not.toBe(a);
    expect(a).not.toContain('alice');
  });

  it('backfills existing accounts and recomputes only when the email changes', async () => {
    expect(await backfillDupIds(db)).toBe(2);
    const id = (await ensureDupId(db, 'u1'))!;
    expect(await backfillDupIds(db)).toBe(0);
    db.update(user).set({ email: 'alice2@x.test' }).where(eq(user.id, 'u1')).run();
    expect(await ensureDupId(db, 'u1')).not.toBe(id);
  });

  it('sends the id only to servers announcing the feature', async () => {
    await ensureDupId(db, 'u1');
    const calls: string[] = [];
    const announce = (yes: boolean) => async (origin: string, f: string) => { calls.push(`${origin} ${f}`); return yes; };
    expect(await dupIdAttachments(db, 'u1', 'https://masto.example/users/a', announce(false))).toEqual([]);
    const att = await dupIdAttachments(db, 'u1', 'https://fed2.example/ap/users/alice', announce(true));
    expect(att).toHaveLength(1);
    expect(calls.at(-1)).toBe(`https://fed2.example ${DUP_ID_FEATURE}`);
    expect(await readDupId((async function* () { yield* att; })())).toBe(await computeDupId('alice@x.test'));
    expect(await readDupId((async function* () { yield new PropertyValue({ name: 'other', value: 'x' }); })())).toBeNull();
  });

  it('records a match when a remote id equals a local one (either order)', async () => {
    const id = (await ensureDupId(db, 'u1'))!;
    expect(onRemoteDupId(db, 'https://fed2.example/ap/users/alice', 'nope')).toBe(0);
    expect(onRemoteDupId(db, 'https://fed2.example/ap/users/alice', id)).toBe(1);
    expect(onRemoteDupId(db, 'https://fed2.example/ap/users/alice', id)).toBe(0); // idempotent
    expect(listDuplicates(db, 'u1')).toMatchObject([{ remoteActorId: 'r1', domain: 'fed2.example', state: 'new' }]);
    expect(listDuplicates(db, 'u2')).toEqual([]);
    // remote id received first, local account computed afterwards
    db.delete(accountDuplicate).run();
    await ensureDupId(db, 'u2');
    onRemoteDupId(db, 'https://fed2.example/ap/users/alice', await computeDupId('bob@x.test'));
    expect(listDuplicates(db, 'u2')).toHaveLength(1);
  });
});
