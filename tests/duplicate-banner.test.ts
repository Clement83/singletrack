import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb, type Db } from '@/db';
import { accountDuplicate, remoteActor, track, user } from '@/db/schema';
import { bannerDuplicate, closeDuplicateBanner, duplicateChoice, setDuplicateState } from '@/lib/federation/duplicates';
import { notifyDuplicate } from '@/lib/federation/duplicate-notify';
import { onRemoteDupId } from '@/lib/federation/dup-id';
import type { MailMessage } from '@/lib/mail';

// Banner, single email and choice screen of a duplicate account (#1973).
let db: Db;
const sent: MailMessage[] = [];
vi.mock('@/lib/mail', async (orig) => ({ ...(await orig<typeof import('@/lib/mail')>()), sendMail: async (m: MailMessage) => { sent.push(m); } }));
const flush = () => new Promise((r) => setTimeout(r, 0));
const DUP = 'a'.repeat(64);

beforeEach(() => {
  db = openDb(':memory:').db;
  sent.length = 0;
  db.insert(user).values([{ id: 'u1', name: 'Alice', email: 'a@x.test', handle: 'alice', dupId: DUP }, { id: 'u2', name: 'Bob', email: 'b@x.test' }]).run();
  db.insert(remoteActor).values([
    { id: 'r1', actorUrl: 'https://fed2.example/ap/users/alice2', handle: 'alice2', domain: 'fed2.example', inboxUrl: 'https://fed2.example/i', fetchedAt: new Date() },
    { id: 'r2', actorUrl: 'https://fed3.example/ap/users/ali', handle: 'ali', domain: 'fed3.example', inboxUrl: 'https://fed3.example/i', fetchedAt: new Date() },
  ]).run();
});

describe('duplicate banner (#1973)', () => {
  it('first detection sends one email to the local address with a link to the choice screen; a second match sends none', async () => {
    expect(onRemoteDupId(db, 'https://fed2.example/ap/users/alice2', DUP)).toBe(1);
    await flush();
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe('a@x.test');
    expect(sent[0].text).toContain('alice2@fed2.example');
    expect(sent[0].text).toMatch(/\/compte\/fusion\?with=/);
    expect(onRemoteDupId(db, 'https://fed3.example/ap/users/ali', DUP)).toBe(1);
    await flush();
    expect(sent).toHaveLength(1);
    expect(notifyDuplicate(db, 'u1', async () => { throw new Error('no'); })).toBe(false);
  });

  it('banner shows the newest open match; closing it is final and keeps the match listed', () => {
    db.insert(accountDuplicate).values([
      { id: 'd1', userId: 'u1', remoteActorId: 'r1', domain: 'fed2.example', detectedAt: new Date(1000) },
      { id: 'd2', userId: 'u1', remoteActorId: 'r2', domain: 'fed3.example', detectedAt: new Date(2000) },
    ]).run();
    expect(bannerDuplicate(db, 'u1')?.id).toBe('d2');
    expect(bannerDuplicate(db, 'u2')).toBeNull();
    expect(closeDuplicateBanner(db, 'u2', 'd2')).toBe(false);
    expect(closeDuplicateBanner(db, 'u1', 'd2')).toBe(true);
    expect(bannerDuplicate(db, 'u1')?.id).toBe('d1');
    setDuplicateState(db, 'u1', 'd1', 'refused');
    expect(bannerDuplicate(db, 'u1')).toBeNull();
    expect(db.select().from(accountDuplicate).all()).toHaveLength(2);
  });

  it('no banner on a moved account', () => {
    db.insert(accountDuplicate).values({ id: 'd1', userId: 'u1', remoteActorId: 'r1', domain: 'fed2.example' }).run();
    db.update(user).set({ movedTo: 'https://fed2.example/ap/users/alice2' }).run();
    expect(bannerDuplicate(db, 'u1')).toBeNull();
  });

  it('choice screen gives both accounts and my counts', () => {
    db.insert(accountDuplicate).values({ id: 'd1', userId: 'u1', remoteActorId: 'r1', domain: 'fed2.example' }).run();
    db.insert(track).values({ source: 'drawn', name: 'T', geometry: { type: 'LineString', coordinates: [[0, 0], [0, 1]] }, startLon: 0, startLat: 0, endLon: 0, endLat: 1, bboxMinLon: 0, bboxMinLat: 0, bboxMaxLon: 0, bboxMaxLat: 1, distanceM: 1, createdBy: 'u1' } as never).run();
    const c = duplicateChoice(db, 'u1', 'd1')!;
    expect(c.match.address).toBe('alice2@fed2.example');
    expect(c.local.tracks).toBe(1);
    expect(c.local.outings).toBe(0);
    expect(duplicateChoice(db, 'u1', 'unknown')?.match.id).toBe('d1');
    expect(duplicateChoice(db, 'u2')).toBeNull();
  });
});
