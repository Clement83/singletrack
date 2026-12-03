import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { openDb, type Db } from '@/db';
import { invitation, outing, outingCoorganizer, remoteOuting, user } from '@/db/schema';
import { ensureHandle } from '@/lib/federation/handle';
import { upsertRemoteActor } from '@/lib/federation/remote-actors';
import { coorganizerCancel, coorganizerEdit, listRemoteOutings, onEvent, parseExt, publishOuting, type EventData, type OutingMsg } from '@/lib/federation/outings';
import { newInviteToken } from '@/lib/outings/tokens';

// Remote co-organiser, screens side (#1976): the organiser's server flags the co-organiser's copy, the main account sends signed edits / cancellations.
const FUTURE = new Date(Date.now() + 7 * 86_400_000);
const snap = { name: 't', geometry: { type: 'LineString', coordinates: [[0, 0], [1, 1]] } } as never;
let db: Db;
const sent: { to: string; msg: OutingMsg }[] = [];
const deps = { deliver: async (_h: string, to: { actorUrl: string }, msg: OutingMsg) => { sent.push({ to: to.actorUrl, msg }); } };

beforeEach(() => {
  vi.stubEnv('FEDERATION', 'on');
  vi.stubEnv('BETTER_AUTH_URL', 'https://old.example');
  vi.stubEnv('PUBLIC_URL', 'https://old.example');
  db = openDb(':memory:').db;
  sent.length = 0;
});
afterEach(() => vi.unstubAllEnvs());

describe('organiser side: the co-organiser gets a flagged copy', () => {
  it('flags only the co-organiser’s Event, addressed to it alone; guests get the normal copy', async () => {
    db.insert(user).values({ id: 'u1', name: 'Alice', email: 'a@x.test' }).run();
    ensureHandle(db, 'u1');
    const main = upsertRemoteActor(db, { actorUrl: 'https://new.example/ap/users/alice', handle: 'alice', displayName: 'Alice', inboxUrl: 'https://new.example/inbox' });
    const guest = upsertRemoteActor(db, { actorUrl: 'https://g.example/ap/users/gus', handle: 'gus', displayName: 'Gus', inboxUrl: 'https://g.example/inbox' });
    db.insert(outing).values({ id: 'o1', slug: 's1', trackSnapshot: snap, title: 'Ride', startsAt: FUTURE, meetingLat: 1, meetingLon: 2, ownerId: 'u1', createdBy: 'u1', visibility: 'public' }).run();
    const { tokenHash, tokenEnc } = newInviteToken();
    db.insert(invitation).values({ outingId: 'o1', tokenHash, tokenEnc, remoteActorId: guest.id, name: 'Gus', origin: 'remote' }).run();
    db.insert(outingCoorganizer).values({ outingId: 'o1', remoteActorId: main.id }).run();
    await publishOuting(db, 'o1', 'Update', deps);
    const toMain = sent.filter((s) => s.to === main.actorUrl);
    const toGuest = sent.filter((s) => s.to === guest.actorUrl);
    expect(toMain).toHaveLength(1);
    expect(toMain[0].msg).toMatchObject({ t: 'event', addressing: 'invite', data: { ext: { coorg: true } } });
    expect(toGuest).toHaveLength(1);
    expect((toGuest[0].msg as { data: EventData }).data.ext.coorg).toBeUndefined();
  });

  it('the flag survives the Event extension round trip, and is ignored unless exactly true', () => {
    const enc = (o: object) => `data:application/json;base64,${Buffer.from(JSON.stringify(o)).toString('base64')}`;
    expect(parseExt(enc({ v: 1, coorg: true }))?.coorg).toBe(true);
    expect(parseExt(enc({ v: 1, coorg: 'yes' }))?.coorg).toBeUndefined();
  });
});

describe('main account side', () => {
  const ORG = 'https://old.example/ap/users/alice';
  const OBJ = 'https://old.example/ap/outings/o1';
  const data = (coorg: boolean): EventData => ({
    objectUrl: OBJ, actorUrl: ORG, title: 'Ride', description: null, startsAt: FUTURE, lat: 1, lon: 2, label: 'Parking',
    ext: { v: 1, level: 'sportif', ebike: 'yes', visibility: 'invite', maxParticipants: null, yesCount: 0, status: 'planned', track: null, ...(coorg ? { coorg: true as const } : {}) },
  });
  const setup = () => {
    vi.stubEnv('BETTER_AUTH_URL', 'https://new.example');
    vi.stubEnv('PUBLIC_URL', 'https://new.example');
    db.insert(user).values({ id: 'm1', name: 'Alice', email: 'm@x.test' }).run();
    db.insert(user).values({ id: 'm2', name: 'Bob', email: 'b@x.test' }).run();
    const h1 = ensureHandle(db, 'm1'), h2 = ensureHandle(db, 'm2');
    upsertRemoteActor(db, { actorUrl: ORG, handle: 'alice', displayName: 'Alice', inboxUrl: 'https://old.example/inbox' });
    return { h1: h1 as unknown as string, h2: h2 as unknown as string };
  };
  const handleOf = (id: string) => db.select({ h: user.handle }).from(user).where(eq(user.id, id)).get()!.h!;

  it('an "invitation only" outing is listed with the badge for the co-organiser only', () => {
    setup();
    onEvent(db, ORG, data(true), [handleOf('m1')]);
    expect(listRemoteOutings(db, 'm1')[0]?.coorganizer).toBe(true);
    expect(listRemoteOutings(db, 'm2')).toHaveLength(0);
  });

  it('edit: forbidden for a participant, otherwise a signed Update attributed to my actor and the copy follows', async () => {
    setup();
    onEvent(db, ORG, data(true), [handleOf('m1')]);
    const id = db.select().from(remoteOuting).get()!.id;
    expect(await coorganizerEdit(db, 'm2', id, { title: 'x' }, deps)).toEqual({ ok: false, error: 'forbidden' });
    expect(sent).toHaveLength(0);
    const later = new Date(FUTURE.getTime() + 3_600_000);
    expect(await coorganizerEdit(db, 'm1', id, { title: ' Nouvelle ', startsAt: later.toISOString(), maxParticipants: 8 }, deps)).toEqual({ ok: true });
    const m = sent[0].msg as Extract<OutingMsg, { t: 'event' }>;
    expect(sent[0].to).toBe(ORG);
    expect(m).toMatchObject({ verb: 'Update', addressing: 'invite', data: { objectUrl: OBJ, title: 'Nouvelle', actorUrl: `https://new.example/ap/users/${handleOf('m1')}`, ext: { maxParticipants: 8 } } });
    expect(m.data.startsAt.getTime()).toBe(later.getTime());
    expect(db.select().from(remoteOuting).get()).toMatchObject({ title: 'Nouvelle', maxParticipants: 8 });
  });

  it('edit: invalid values are refused before anything is sent', async () => {
    setup();
    onEvent(db, ORG, data(true), [handleOf('m1')]);
    const id = db.select().from(remoteOuting).get()!.id;
    for (const bad of [{ title: ' ' }, { startsAt: 'nope' }, { maxParticipants: 0 }, { level: 'x' }]) expect(await coorganizerEdit(db, 'm1', id, bad, deps)).toEqual({ ok: false, error: 'invalid' });
    expect(sent).toHaveLength(0);
  });

  it('cancel: Delete(Event) to the organiser, copy cancelled; a participant cannot; a closed outing is refused', async () => {
    setup();
    onEvent(db, ORG, data(true), [handleOf('m1')]);
    const id = db.select().from(remoteOuting).get()!.id;
    expect(await coorganizerCancel(db, 'm2', id, deps)).toEqual({ ok: false, error: 'forbidden' });
    expect(await coorganizerCancel(db, 'm1', id, deps)).toEqual({ ok: true });
    expect(sent[0]).toMatchObject({ to: ORG, msg: { t: 'delete', objectUrl: OBJ } });
    expect(db.select().from(remoteOuting).get()!.status).toBe('cancelled');
    expect(await coorganizerCancel(db, 'm1', id, deps)).toEqual({ ok: false, error: 'closed' });
  });

  it('an update without the flag never makes anyone co-organiser, nor removes the badge', () => {
    setup();
    onEvent(db, ORG, data(false), [handleOf('m1')]);
    expect(db.select().from(remoteOuting).get()!.coorgUserId).toBeNull();
    onEvent(db, ORG, data(true), [handleOf('m1')]);
    onEvent(db, ORG, data(false), []);
    expect(listRemoteOutings(db, 'm1')[0].coorganizer).toBe(true);
  });
});
