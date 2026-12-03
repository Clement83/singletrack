import { getDb } from '@/db';
import { assertUser, unauthorized } from '@/lib/current-user';
import { coorganizerEdit, type CoorgEdit } from '@/lib/federation/outings';
import { coorgResponse } from '@/lib/federation/coorg-http';
import { rateLimit } from '@/lib/outings/rate-limit';

export const dynamic = 'force-dynamic';

/** Private (#1976). Edit of an outing from another server that I co-organise: sent signed to the organiser's server, which decides. */
export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
  let user;
  try { user = await assertUser(); } catch (e) { return unauthorized(e); }
  if (!rateLimit(`remote-coorg:${user.id}`, 20, 60_000)) return Response.json({ error: 'rate_limited' }, { status: 429 });
  const body = (await req.json().catch(() => null)) as CoorgEdit | null;
  if (!body || typeof body !== 'object') return Response.json({ error: 'invalid' }, { status: 422 });
  return coorgResponse(await coorganizerEdit(getDb().db, user.id, (await params).id, body));
}
