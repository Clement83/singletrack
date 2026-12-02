import { and, eq } from 'drizzle-orm';
import type { Db } from '@/db';
import { accountDuplicate, remoteActor, user } from '@/db/schema';

/** Duplicate accounts shown to their owner and to the admin (#1969). Detection lives in `dup-id.ts` (#1966). */
export type DuplicateState = 'new' | 'refused' | 'linked';

export type DuplicateRow = {
  id: string;
  domain: string;
  /** `handle@domain` of the remote account. */
  address: string;
  actorUrl: string;
  state: DuplicateState;
  detectedAt: number;
};

const toRow = (r: { id: string; domain: string; handle: string; actorUrl: string; state: string; detectedAt: Date }): DuplicateRow => ({
  id: r.id,
  domain: r.domain,
  address: `${r.handle}@${r.domain}`,
  actorUrl: r.actorUrl,
  state: (r.state === 'refused' || r.state === 'linked' ? r.state : 'new'),
  detectedAt: r.detectedAt.getTime(),
});

const select = (db: Db) =>
  db.select({ id: accountDuplicate.id, userId: accountDuplicate.userId, domain: accountDuplicate.domain, handle: remoteActor.handle, actorUrl: remoteActor.actorUrl, state: accountDuplicate.state, detectedAt: accountDuplicate.detectedAt })
    .from(accountDuplicate).innerJoin(remoteActor, eq(remoteActor.id, accountDuplicate.remoteActorId));

/** My own matches (never someone else's), most recent first. */
export function duplicatesOf(db: Db, userId: string): DuplicateRow[] {
  return select(db).where(eq(accountDuplicate.userId, userId)).all().map(toRow).sort((a, b) => b.detectedAt - a.detectedAt);
}

/** Admin: accounts with at least one match, read only. Never exposes an email beyond what the admin already sees. */
export function duplicatesForAdmin(db: Db): { userId: string; name: string; email: string; rows: DuplicateRow[] }[] {
  const byUser = new Map<string, DuplicateRow[]>();
  for (const r of select(db).all()) byUser.set(r.userId, [...(byUser.get(r.userId) ?? []), toRow(r)]);
  const out: { userId: string; name: string; email: string; rows: DuplicateRow[] }[] = [];
  for (const [userId, rows] of byUser) {
    const u = db.select({ name: user.name, email: user.email }).from(user).where(eq(user.id, userId)).get();
    if (u) out.push({ userId, ...u, rows: rows.sort((a, b) => b.detectedAt - a.detectedAt) });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** "It's not me" / take it back: only between `new` and `refused`; a `linked` match never changes. False = not mine or not changeable. */
export function setDuplicateState(db: Db, userId: string, id: string, state: 'new' | 'refused'): boolean {
  const cur = db.select({ state: accountDuplicate.state }).from(accountDuplicate).where(and(eq(accountDuplicate.id, id), eq(accountDuplicate.userId, userId))).get();
  if (!cur || cur.state === 'linked') return false;
  db.update(accountDuplicate).set({ state }).where(and(eq(accountDuplicate.id, id), eq(accountDuplicate.userId, userId))).run();
  return true;
}
