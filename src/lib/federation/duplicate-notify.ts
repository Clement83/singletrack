import { and, eq, isNotNull } from 'drizzle-orm';
import type { Db } from '@/db';
import { accountDuplicate, remoteActor, user } from '@/db/schema';
import { sendInBackground, sendMail, type Mailer } from '@/lib/mail';
import { duplicateMail } from '@/lib/mail-templates';
import { publicOrigin } from './config';

/**
 * Single email of the first duplicate-account detection (#1973, epic #1887): at most one per account, ever (a second match
 * on another server does not send another one). The mail only links to the choice screen; it proves and changes nothing.
 * Marks the oldest unnotified row, then sends in the background (a mail failure never blocks the detection).
 */
export function notifyDuplicate(db: Db, userId: string, mailer: Mailer = sendMail): boolean {
  const already = db.select({ id: accountDuplicate.id }).from(accountDuplicate).where(and(eq(accountDuplicate.userId, userId), isNotNull(accountDuplicate.notifiedAt))).get();
  if (already) return false;
  const row = db.select().from(accountDuplicate).where(eq(accountDuplicate.userId, userId)).orderBy(accountDuplicate.detectedAt).get();
  const u = db.select({ email: user.email, locale: user.locale }).from(user).where(eq(user.id, userId)).get();
  if (!row || !u) return false;
  db.update(accountDuplicate).set({ notifiedAt: new Date() }).where(eq(accountDuplicate.id, row.id)).run();
  const actor = db.select({ handle: remoteActor.handle, domain: remoteActor.domain }).from(remoteActor).where(eq(remoteActor.id, row.remoteActorId)).get();
  const address = actor ? `${actor.handle}@${actor.domain}` : row.domain;
  sendInBackground(mailer, duplicateMail(u.email, { address, url: `${publicOrigin()}/compte/fusion?with=${row.id}` }, u.locale));
  return true;
}
