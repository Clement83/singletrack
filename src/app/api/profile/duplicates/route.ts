import { getDb } from '@/db';
import { assertUser, unauthorized } from '@/lib/current-user';
import { closeDuplicateBanner, duplicatesOf, setDuplicateState } from '@/lib/federation/duplicates';

export const dynamic = 'force-dynamic';

/** Private (#1969). My duplicate-account matches, only mine. */
export async function GET() {
  let user;
  try { user = await assertUser(); } catch (e) { return unauthorized(e); }
  return Response.json({ duplicates: duplicatesOf(getDb().db, user.id) });
}

/** `{ id, close: true }` (#1973): closes the banner for good. */
/** `{ id, state: 'refused' | 'new' }`: "It's not me" / undo. Not mine or already linked ⇒ 404. */
export async function PUT(req: Request) {
  let user;
  try { user = await assertUser(); } catch (e) { return unauthorized(e); }
  const body = (await req.json().catch(() => null)) as { id?: unknown; state?: unknown } | null;
  if (typeof body?.id === 'string' && (body as { close?: unknown }).close === true) {
    return closeDuplicateBanner(getDb().db, user.id, body.id) ? Response.json({ ok: true }) : Response.json({ error: 'not_found' }, { status: 404 });
  }
  if (typeof body?.id !== 'string' || (body.state !== 'refused' && body.state !== 'new')) return Response.json({ error: 'invalid' }, { status: 422 });
  return setDuplicateState(getDb().db, user.id, body.id, body.state) ? Response.json({ ok: true }) : Response.json({ error: 'not_found' }, { status: 404 });
}
