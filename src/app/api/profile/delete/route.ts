import { getDb } from '@/db';
import { assertUser, unauthorized } from '@/lib/current-user';
import { confirmDelete, defaultDeleteDeps, startDelete } from '@/lib/account-delete';
import { sendMail } from '@/lib/mail';

export const dynamic = 'force-dynamic';

/** Private (#1967). `POST` emails a fresh code; `DELETE {code}` deletes the account for good. Open to a moved account (`allowMoved`). */
export async function POST() {
  let user;
  try { user = await assertUser({ allowMoved: true }); } catch (e) { return unauthorized(e); }
  const r = startDelete(getDb().db, user.id, { mailer: sendMail });
  return r.ok ? Response.json({ ok: true }) : Response.json({ error: r.error }, { status: r.error === 'tooManyRequests' ? 429 : 400 });
}

export async function DELETE(req: Request) {
  let user;
  try { user = await assertUser({ allowMoved: true }); } catch (e) { return unauthorized(e); }
  const body = (await req.json().catch(() => null)) as { code?: unknown } | null;
  const r = await confirmDelete(getDb().db, user.id, body?.code, defaultDeleteDeps());
  return r.ok ? Response.json({ ok: true }) : Response.json({ error: r.error }, { status: 400 });
}
