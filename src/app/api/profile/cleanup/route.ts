import { getDb } from '@/db';
import { assertUser, unauthorized } from '@/lib/current-user';
import { keepMainRedirect, keepOldRedirect } from '@/lib/federation/cleanup';

export const dynamic = 'force-dynamic';

/**
 * Private (#1978). "Keep the redirect" after the merge: `{ importId }` on the main account hides the offer for that import;
 * no body on the old (moved) account hides its offer (`allowMoved`). Nothing to dismiss ⇒ 404.
 */
export async function POST(req: Request) {
  let user;
  try { user = await assertUser({ allowMoved: true }); } catch (e) { return unauthorized(e); }
  const body = (await req.json().catch(() => null)) as { importId?: unknown } | null;
  const { db } = getDb();
  const ok = typeof body?.importId === 'string' ? keepMainRedirect(db, user.id, body.importId) : keepOldRedirect(db, user.id);
  return ok ? Response.json({ ok: true }) : Response.json({ error: 'notFound' }, { status: 404 });
}
