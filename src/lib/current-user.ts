import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { eq } from 'drizzle-orm';
import { getDb } from '@/db';
import { user as userTable } from '@/db/schema';
import { getAuth } from './auth';
import { WRITE_HEADER } from './current-user-const';

/**
 * Single entry point to know "who is signed in": if auth changes (e.g. an Authelia `Remote-User`
 * header at exposure, #1339), only this file has to change.
 */
export async function getCurrentUser() {
  const session = await getAuth().api.getSession({ headers: await headers() });
  return session?.user ?? null;
}

/** Private pages and layouts: redirects to /login without a session. */
export async function requireUser() {
  const user = await getCurrentUser();
  if (!user) redirect('/login');
  return user;
}

export class UnauthorizedError extends Error {
  constructor() {
    super('Non connecté');
  }
}

/** The account moved to another server (#1968): writes are refused (403 `accountMoved`). */
export class AccountMovedError extends Error {
  constructor() {
    super('Account moved');
  }
}


/**
 * Write Server Actions and Route Handlers: throws UnauthorizedError (to translate into 401), and AccountMovedError (403) on a write
 * by a moved account (#1968; reads stay open, `allowMoved` for the routes that manage the move itself).
 */
export async function assertUser(opts: { allowMoved?: boolean } = {}) {
  const user = await getCurrentUser();
  if (!user) throw new UnauthorizedError();
  if (!opts.allowMoved && (await headers()).get(WRITE_HEADER) === '1') {
    const row = getDb().db.select({ movedTo: userTable.movedTo }).from(userTable).where(eq(userTable.id, user.id)).get();
    if (row?.movedTo) throw new AccountMovedError();
  }
  return user;
}

/** Standard 401 response for private Route Handlers: `try { await assertUser() } catch (e) { return unauthorized(e) }`. */
export function unauthorized(e: unknown) {
  if (e instanceof UnauthorizedError) return Response.json({ error: 'unauthorized' }, { status: 401 });
  if (e instanceof AccountMovedError) return Response.json({ error: 'accountMoved' }, { status: 403 });
  throw e;
}
