import { getDb } from '@/db';
import { assertUser, unauthorized } from '@/lib/current-user';
import { removeAlias } from '@/lib/federation/alias';

export const dynamic = 'force-dynamic';

/** Private (#1965): removes one alias of my account. Unknown or not mine ⇒ 404. */
export async function DELETE(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  let user;
  try { user = await assertUser(); } catch (e) { return unauthorized(e); }
  const { id } = await params;
  return removeAlias(getDb().db, user.id, id) ? Response.json({ ok: true }) : Response.json({ error: 'notFound' }, { status: 404 });
}
