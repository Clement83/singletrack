import { mkdtempSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { openDb, type Db } from '@/db';
import { deletedAccount, friendship, invitation, outing, outingPhoto, remoteActor, session, track, user } from '@/db/schema';
import { remotePairKey, pairKey } from '@/lib/friends';
import { confirmDelete, startDelete, type DeleteDeps } from '@/lib/account-delete';
import { generateHandle, isDeletedHandle } from '@/lib/federation/handle';
import { onActorDeleted, type Outbound } from '@/lib/federation/friends';
import type { MailMessage } from '@/lib/mail';

// Account deletion (#1967): code, cascades without touching anybody else, outings cancelled / anonymised / erased, Delete sent.
let db: Db;
let dir: string;
let mails: MailMessage[];
let sent: { to: string; msg: Outbound }[];
let published: string[];
let deps: DeleteDeps;
const FUTURE = new Date(Date.now() + 5 * 86_400_000);
const PAST = new Date(Date.now() - 5 * 86_400_000);
const snap = { name: 't', geometry: { type: 'LineString', coordinates: [[0, 0], [0, 1]] } } as never;

beforeEach(() => {
  vi.stubEnv('FEDERATION', 'on');
  vi.stubEnv('PUBLIC_URL', 'https://home.example');
  vi.stubEnv('BETTER_AUTH_URL', 'https://home.example');
  db = openDb(':memory:').db;
  dir = mkdtempSync(join(tmpdir(), 'st-del-'));
  mails = []; sent = []; published = [];
  db.insert(user).values([
    { id: 'u1', name: 'Alice', email: 'alice@x.test', handle: 'alice' },
    { id: 'u2', name: 'Bob', email: 'bob@x.test', handle: 'bob' },
  ]).run();
  deps = {
    fed: { resolve: async () => null, deliver: async (_h, to, msg) => { sent.push({ to: to.actorUrl, msg }); } },
    mailer: async (m) => { mails.push(m); },
    dir,
    publish: async (_db, id) => { published.push(id); },
  };
});
afterEach(() => vi.unstubAllEnvs());

const flush = () => new Promise((r) => setTimeout(r, 0));
const codeOf = async () => { await flush(); return /\b(\d{6})\b/.exec(mails.at(-1)!.text)![1]; };
const mkOuting = (id: string, o: Partial<typeof outing.$inferInsert>) =>
  db.insert(outing).values({ id, slug: `s-${id}`, trackSnapshot: snap, title: id, startsAt: FUTURE, meetingLat: 0, meetingLon: 0, ownerId: 'u1', createdBy: 'u1', ...o }).run();
const mkPhoto = (outingId: string, id: string, author: string | null, invitationId: string | null = null) => {
  db.insert(outingPhoto).values({ id, outingId, authorUserId: author, invitationId, width: 1, height: 1 }).run();
  mkdirSync(join(dir, outingId), { recursive: true });
  writeFileSync(join(dir, outingId, `${id}.jpg`), 'x');
  writeFileSync(join(dir, outingId, `${id}.thumb.jpg`), 'x');
};
const mkGuest = (id: string, outingId: string, userId: string | null) =>
  db.insert(invitation).values({ id, outingId, tokenHash: `h-${id}`, userId, name: userId ?? 'guest', status: 'yes' }).run();

describe('code', () => {
  it('refuses without the right code, 3 attempts, and does not delete', async () => {
    expect((await confirmDelete(db, 'u1', '123456', deps)).ok).toBe(false);
    expect(startDelete(db, 'u1', deps).ok).toBe(true);
    const code = await codeOf();
    const bad = code === '000000' ? '000001' : '000000';
    for (let i = 0; i < 3; i++) expect((await confirmDelete(db, 'u1', bad, deps)).ok).toBe(false);
    expect((await confirmDelete(db, 'u1', code, deps)).ok).toBe(false); // challenge burnt
    expect(db.select().from(user).where(eq(user.id, 'u1')).get()).toBeDefined();
  });
  it('rate-limits a second code', () => {
    expect(startDelete(db, 'u1', deps).ok).toBe(true);
    expect(startDelete(db, 'u1', deps)).toEqual({ ok: false, error: 'tooManyRequests' });
  });
});

describe('deletion', () => {
  it('erases mine, keeps everybody else untouched', async () => {
    db.insert(session).values({ id: 's1', userId: 'u1', token: 't1', expiresAt: FUTURE }).run();
    db.insert(session).values({ id: 's2', userId: 'u2', token: 't2', expiresAt: FUTURE }).run();
    const t = (id: string, createdBy: string, visibility: 'public' | 'private') =>
      db.insert(track).values({ id, slug: id, source: 'manual', name: id, geometry: { type: 'LineString', coordinates: [[0, 0], [0, 1]] }, bboxMinLon: 0, bboxMinLat: 0, bboxMaxLon: 0, bboxMaxLat: 1, startLon: 0, startLat: 0, distanceM: 1, createdBy, visibility }).run();
    t('mine-private', 'u1', 'private'); t('mine-public', 'u1', 'public'); t('bobs', 'u2', 'private');
    // Past outing of mine shared with Bob (anonymised), Bob's photo on it stays, mine goes.
    mkOuting('shared', { startsAt: PAST });
    mkGuest('gb', 'shared', 'u2');
    mkPhoto('shared', 'p-mine', 'u1'); mkPhoto('shared', 'p-bob', 'u2', 'gb');
    // Bob's outing where I was a guest: my answer and photo go.
    mkOuting('bobs-outing', { ownerId: 'u2', createdBy: 'u2', startsAt: PAST });
    mkGuest('ga', 'bobs-outing', 'u1'); mkPhoto('bobs-outing', 'p-a', null, 'ga');
    // Local friendship Alice–Bob.
    db.insert(friendship).values({ requesterId: 'u1', addresseeId: 'u2', pairKey: pairKey('u1', 'u2'), status: 'accepted' }).run();

    startDelete(db, 'u1', deps);
    expect((await confirmDelete(db, 'u1', await codeOf(), deps)).ok).toBe(true);

    expect(db.select().from(user).where(eq(user.id, 'u1')).get()).toBeUndefined();
    expect(db.select().from(session).all().map((s) => s.id)).toEqual(['s2']);
    expect(db.select().from(track).all().map((x) => x.id).sort()).toEqual(['bobs', 'mine-public']);
    expect(db.select({ c: track.createdBy }).from(track).where(eq(track.id, 'mine-public')).get()!.c).toBeNull();
    const shared = db.select().from(outing).where(eq(outing.id, 'shared')).get()!;
    expect(shared.ownerId).toBeNull(); expect(shared.createdBy).toBeNull();
    expect(db.select().from(outing).where(eq(outing.id, 'bobs-outing')).get()).toBeDefined();
    expect(db.select().from(outingPhoto).all().map((p) => p.id)).toEqual(['p-bob']);
    expect(existsSync(join(dir, 'shared', 'p-mine.jpg'))).toBe(false);
    expect(existsSync(join(dir, 'shared', 'p-mine.thumb.jpg'))).toBe(false);
    expect(existsSync(join(dir, 'bobs-outing', 'p-a.jpg'))).toBe(false);
    expect(existsSync(join(dir, 'shared', 'p-bob.jpg'))).toBe(true);
    expect(db.select().from(invitation).all().map((i) => i.id)).toEqual(['gb']);
    expect(db.select().from(friendship).all()).toHaveLength(0);
    expect(db.select().from(user).where(eq(user.id, 'u2')).get()).toBeDefined();
  });

  it('erases a past outing nobody else took part in, with its media; keeps a public one', async () => {
    mkOuting('solo', { startsAt: PAST, visibility: 'invite' });
    mkPhoto('solo', 'p1', 'u1');
    mkOuting('pub', { startsAt: PAST, visibility: 'public' });
    startDelete(db, 'u1', deps);
    await confirmDelete(db, 'u1', await codeOf(), deps);
    expect(db.select().from(outing).all().map((o) => o.id)).toEqual(['pub']);
    expect(existsSync(join(dir, 'solo'))).toBe(false);
  });

  it('cancels an upcoming outing: participants emailed, new status published', async () => {
    mkOuting('next', {});
    mkGuest('gb', 'next', 'u2');
    mkOuting('mine-alone', {});
    startDelete(db, 'u1', deps);
    const code = await codeOf();
    mails.length = 0;
    await confirmDelete(db, 'u1', code, deps);
    await flush();
    const o = db.select().from(outing).where(eq(outing.id, 'next')).get()!;
    expect(o.status).toBe('cancelled');
    expect(o.ownerId).toBeNull();
    expect(mails.some((m) => m.to === 'bob@x.test')).toBe(true);
    expect(published).toContain('next');
    expect(db.select().from(outing).where(eq(outing.id, 'mine-alone')).get()).toBeUndefined();
  });

  it('sends Delete to every remote friend, then leaves a tombstone: handle 410-able and never reused', async () => {
    db.insert(remoteActor).values({ id: 'r1', actorUrl: 'https://far.example/ap/users/carl', handle: 'carl', domain: 'far.example', inboxUrl: 'https://far.example/inbox', fetchedAt: new Date() }).run();
    db.insert(friendship).values({ requesterId: 'u1', remoteActorId: 'r1', pairKey: remotePairKey('u1', 'r1'), status: 'accepted' }).run();
    startDelete(db, 'u1', deps);
    await confirmDelete(db, 'u1', await codeOf(), deps);
    expect(sent).toEqual([{ to: 'https://far.example/ap/users/carl', msg: { t: 'delete' } }]);
    expect(isDeletedHandle(db, 'alice')).toBe(true);
    expect(db.select().from(deletedAccount).all()).toHaveLength(1);
    expect(generateHandle(db, 'Alice')).toBe('alice2');
  });

  it('works for a moved account too', async () => {
    db.update(user).set({ movedTo: 'https://new.example/ap/users/alice', movedAt: new Date() }).where(eq(user.id, 'u1')).run();
    startDelete(db, 'u1', deps);
    expect((await confirmDelete(db, 'u1', await codeOf(), deps)).ok).toBe(true);
    expect(isDeletedHandle(db, 'alice')).toBe(true);
  });
});

describe('Delete(actor) received', () => {
  it('removes the remote account and its friendship, only for its own actor', () => {
    db.insert(remoteActor).values({ id: 'r1', actorUrl: 'https://far.example/ap/users/carl', handle: 'carl', domain: 'far.example', inboxUrl: 'https://far.example/inbox', fetchedAt: new Date() }).run();
    db.insert(friendship).values({ requesterId: 'u1', remoteActorId: 'r1', pairKey: remotePairKey('u1', 'r1'), status: 'accepted' }).run();
    expect(onActorDeleted(db, 'https://far.example/ap/users/carl', 'https://far.example/ap/users/dan')).toBe(false);
    expect(db.select().from(friendship).all()).toHaveLength(1);
    expect(onActorDeleted(db, 'https://far.example/ap/users/carl', 'https://far.example/ap/users/carl')).toBe(true);
    expect(db.select().from(friendship).all()).toHaveLength(0);
    expect(db.select().from(remoteActor).all()).toHaveLength(0);
  });
});
