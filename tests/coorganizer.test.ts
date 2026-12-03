import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { openDb, type Db } from '@/db';
import { invitation, outing, outingCoorganizer, remoteActor, user } from '@/db/schema';
import { confirmMove, startMove, type MoveDeps } from '@/lib/federation/move';
import { onCoorganizerDelete, onCoorganizerInvite, onCoorganizerUpdate, isCoorganizer } from '@/lib/federation/coorganizer';
import { eventData, outingObjectUrl } from '@/lib/federation/outings';
import { newInviteToken, hashToken } from '@/lib/outings/tokens';
import { getInvitationByToken } from '@/lib/outings/service';

// Remote co-organiser (#1972): set by the move, signed Update/Delete/Invite accepted only from it.
let db: Db;
let mails: string[];
const MAIN = 'https://new.example/ap/users/alice';
const OTHER = 'https://evil.example/ap/users/eve';
const FUTURE = new Date(Date.now() + 7 * 86_400_000);

const snap = { name: 't', geometry: { type: 'LineString', coordinates: [[0, 0], [1, 1]] } } as never;
const addOuting = (id: string, startsAt: Date, status: 'planned' | 'cancelled' = 'planned') =>
  db.insert(outing).values({ id, slug: `s-${id}`, trackSnapshot: snap, title: `Ride ${id}`, startsAt, meetingLat: 1, meetingLon: 2, ownerId: 'u1', createdBy: 'u1', status, visibility: 'invite' }).run();
const addActor = (id: string, url: string) =>
  db.insert(remoteActor).values({ id, actorUrl: url, handle: id, domain: new URL(url).host, inboxUrl: `${url}/inbox`, fetchedAt: new Date() }).run();

beforeEach(() => {
  vi.stubEnv('FEDERATION', 'on');
  vi.stubEnv('PUBLIC_URL', 'https://old.example');
  vi.stubEnv('BETTER_AUTH_URL', 'https://old.example');
  db = openDb(':memory:').db;
  db.insert(user).values({ id: 'u1', name: 'Alice', email: 'alice@x.test', handle: 'alice' }).run();
  mails = [];
});
afterEach(() => vi.unstubAllEnvs());

const move = async () => {
  const deps: MoveDeps = {
    resolve: async ({ handle, domain }) => ({ actorUrl: `https://${domain}/ap/users/${handle}`, handle, displayName: null, inboxUrl: `https://${domain}/ap/users/${handle}/inbox`, sharedInboxUrl: null }),
    deliver: async () => {}, fetchAliases: async () => ['https://old.example/ap/users/alice'],
    mailer: async (m) => { mails.push(m.text); },
  };
  await startMove(db, 'u1', 'alice@new.example', deps);
  await new Promise((r) => setTimeout(r, 0));
  return confirmMove(db, 'u1', /\b(\d{6})\b/.exec(mails.at(-1)!)![1], deps);
};

describe('co-organiser after a move', () => {
  it('becomes co-organiser of upcoming planned outings only', async () => {
    addOuting('up', FUTURE);
    addOuting('past', new Date(Date.now() - 3 * 86_400_000));
    addOuting('cancelled', FUTURE, 'cancelled');
    expect((await move()).ok).toBe(true);
    const rows = db.select().from(outingCoorganizer).all();
    expect(rows.map((r) => r.outingId)).toEqual(['up']);
    const actor = db.select().from(remoteActor).where(eq(remoteActor.actorUrl, MAIN)).get()!;
    expect(isCoorganizer(db, 'up', actor.id)).toBe(true);
  });

  it('keeps old invitation links working', async () => {
    addOuting('up', FUTURE);
    const { token, tokenHash, tokenEnc } = newInviteToken();
    db.insert(invitation).values({ outingId: 'up', tokenHash, tokenEnc, name: 'Bob' }).run();
    await move();
    expect(getInvitationByToken(db, token)?.invitation.name).toBe('Bob');
    expect(hashToken(token)).toBe(tokenHash);
  });
});

describe('signed activities', () => {
  beforeEach(async () => {
    addOuting('up', FUTURE);
    await move();
    addActor('eve', OTHER);
  });
  const edited = (actor: string, patch: Record<string, unknown> = {}) => {
    const d = eventData(db, db.select().from(outing).where(eq(outing.id, 'up')).get()!)!;
    return { ...d, actorUrl: actor, title: 'New title', ...patch };
  };

  it('Update from the co-organiser edits the outing', () => {
    expect(onCoorganizerUpdate(db, MAIN, edited(MAIN, { lat: 5 }))).toEqual({ ok: true });
    const o = db.select().from(outing).get()!;
    expect(o.title).toBe('New title');
    expect(o.meetingLat).toBe(5);
    expect(o.ownerId).toBe('u1'); // still attributed to the organiser
  });

  it('Update from another actor, or claiming another actor, is refused', () => {
    expect(onCoorganizerUpdate(db, OTHER, edited(OTHER))).toEqual({ ok: false, reason: 'forbidden' });
    expect(onCoorganizerUpdate(db, OTHER, edited(MAIN))).toEqual({ ok: false, reason: 'forbidden' });
    expect(db.select().from(outing).get()!.title).toBe('Ride up');
  });

  it('refuses making the outing public, invalid data, and a past outing', () => {
    expect(onCoorganizerUpdate(db, MAIN, edited(MAIN, { ext: { ...edited(MAIN).ext, visibility: 'public' } }))).toEqual({ ok: false, reason: 'invalid' });
    expect(onCoorganizerUpdate(db, MAIN, edited(MAIN, { title: '  ' }))).toEqual({ ok: false, reason: 'invalid' });
    db.update(outing).set({ startsAt: new Date(Date.now() - 2 * 86_400_000) }).run();
    expect(onCoorganizerUpdate(db, MAIN, edited(MAIN))).toEqual({ ok: false, reason: 'closed' });
  });

  it('Delete cancels (only from the co-organiser)', () => {
    expect(onCoorganizerDelete(db, OTHER, outingObjectUrl('up'))).toEqual({ ok: false, reason: 'forbidden' });
    expect(db.select().from(outing).get()!.status).toBe('planned');
    expect(onCoorganizerDelete(db, MAIN, outingObjectUrl('up'))).toEqual({ ok: true });
    expect(db.select().from(outing).get()!.status).toBe('cancelled');
  });

  it('Invite creates a remote invitation for a known actor, once', () => {
    addActor('carl', 'https://far.example/ap/users/carl');
    expect(onCoorganizerInvite(db, OTHER, outingObjectUrl('up'), 'https://far.example/ap/users/carl')).toEqual({ ok: false, reason: 'forbidden' });
    expect(onCoorganizerInvite(db, MAIN, outingObjectUrl('up'), 'https://nobody.example/ap/users/x')).toEqual({ ok: false, reason: 'invalid' });
    expect(onCoorganizerInvite(db, MAIN, outingObjectUrl('up'), 'https://far.example/ap/users/carl')).toEqual({ ok: true });
    onCoorganizerInvite(db, MAIN, outingObjectUrl('up'), 'https://far.example/ap/users/carl');
    const inv = db.select().from(invitation).where(eq(invitation.remoteActorId, 'carl')).all();
    expect(inv).toHaveLength(1);
    expect(inv[0].origin).toBe('remote');
  });

  it('unknown outing: not_found', () => {
    expect(onCoorganizerDelete(db, MAIN, outingObjectUrl('nope'))).toEqual({ ok: false, reason: 'not_found' });
  });
});
