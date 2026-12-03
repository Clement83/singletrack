import { and, asc, eq, gt } from 'drizzle-orm';
import type { Db } from '@/db';
import { accountImport, outing, outingCoorganizer, user } from '@/db/schema';
import { EXPORT_COLLECTIONS } from './export';

/**
 * After the account merge (#1978, epic #1887, docs/account-merge.md §18): once everything is recovered, the person is
 * **offered** (never forced) to delete the old account with the regular account deletion (#1967), or to keep the redirect.
 *
 * - Main account: offered for an import that is `done` with every collection read to its end and **no failed item**.
 *   "Delete" leads to the old server's Options page (deletion there, emailed code); "Keep" hides the offer for that import.
 * - Old account: its server cannot see the import's outcome, so it offers once the main account has read **every export
 *   collection to its last page** (`user.export_read`, recorded by the export). "Delete" leads to the deletion with the
 *   upcoming outings it would cancel listed first (co-organised ones flagged); "Keep" leaves the account a redirect.
 */

export type MainCleanupOffer = { importId: string; source: string; deleteUrl: string };

/** Address `handle@host` of an actor URL (the URL itself if it does not parse). */
export function actorAddress(actorUrl: string): string {
  try {
    const u = new URL(actorUrl);
    return `${decodeURIComponent(u.pathname.split('/').pop() ?? '')}@${u.host}`;
  } catch { return actorUrl; }
}

/** Options page of the old server, deletion opened. */
export const oldDeleteUrl = (actorUrl: string) => `${new URL(actorUrl).origin}/compte?supprimer=1#account-delete`;

/** True when an import recovered everything: done, every collection finished, nothing failed. */
export function importComplete(row: Pick<typeof accountImport.$inferSelect, 'status' | 'progress'>): boolean {
  if (row.status !== 'done') return false;
  const cols = Object.values(row.progress ?? {});
  return cols.length > 0 && cols.every((c) => c.finished && c.failed === 0);
}

/** Offers on the main account: one per complete import whose offer was not dismissed. */
export function mainCleanupOffers(db: Db, userId: string): MainCleanupOffer[] {
  return db.select().from(accountImport).where(eq(accountImport.userId, userId)).orderBy(asc(accountImport.createdAt)).all()
    .filter((r) => !r.cleanupKeptAt && importComplete(r))
    .flatMap((r) => {
      try { return [{ importId: r.id, source: actorAddress(r.sourceActorUrl), deleteUrl: oldDeleteUrl(r.sourceActorUrl) }]; } catch { return []; }
    });
}

/** "Keep the redirect" on the main account. False if the import is not mine. */
export function keepMainRedirect(db: Db, userId: string, importId: string, now = new Date()): boolean {
  return db.update(accountImport).set({ cleanupKeptAt: now })
    .where(and(eq(accountImport.id, importId), eq(accountImport.userId, userId))).run().changes > 0;
}

/** Export: a collection was served to its last page to the main account. Recorded once per collection. */
export function markExportRead(db: Db, userId: string, collection: string): void {
  const row = db.select({ read: user.exportRead }).from(user).where(eq(user.id, userId)).get();
  if (!row) return;
  const read = row.read ?? [];
  if (read.includes(collection)) return;
  db.update(user).set({ exportRead: [...read, collection] }).where(eq(user.id, userId)).run();
}

export type UpcomingOuting = { slug: string; title: string; startsAt: string; coorganized: boolean };

/** Upcoming outings I organise, cancelled by a deletion (#1967); `coorganized` = a co-organiser was added by the move (#1972). */
export function upcomingOwnedOutings(db: Db, userId: string, now = new Date()): UpcomingOuting[] {
  const rows = db.select({ id: outing.id, slug: outing.slug, title: outing.title, startsAt: outing.startsAt }).from(outing)
    .where(and(eq(outing.ownerId, userId), eq(outing.status, 'planned'), gt(outing.startsAt, now))).orderBy(asc(outing.startsAt)).all();
  return rows.map((o) => ({
    slug: o.slug, title: o.title, startsAt: o.startsAt.toISOString(),
    coorganized: !!db.select({ id: outingCoorganizer.id }).from(outingCoorganizer).where(eq(outingCoorganizer.outingId, o.id)).get(),
  }));
}

export type OldCleanupOffer = { address: string; upcoming: UpcomingOuting[] };

/** Offer on the old account: moved, every export collection read to its end, not dismissed. */
export function oldCleanupOffer(db: Db, userId: string, now = new Date()): OldCleanupOffer | null {
  const u = db.select({ movedTo: user.movedTo, read: user.exportRead, kept: user.cleanupKeptAt }).from(user).where(eq(user.id, userId)).get();
  if (!u?.movedTo || u.kept) return null;
  const read = new Set(u.read ?? []);
  if (!EXPORT_COLLECTIONS.every((c) => read.has(c))) return null;
  return { address: actorAddress(u.movedTo), upcoming: upcomingOwnedOutings(db, userId, now) };
}

/** "Keep the redirect" on the old account. False if there is nothing to dismiss. */
export function keepOldRedirect(db: Db, userId: string, now = new Date()): boolean {
  if (!oldCleanupOffer(db, userId, now)) return false;
  db.update(user).set({ cleanupKeptAt: now }).where(eq(user.id, userId)).run();
  return true;
}
