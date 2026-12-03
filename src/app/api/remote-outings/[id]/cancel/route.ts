import { getDb } from '@/db';
import { assertUser, unauthorized } from '@/lib/current-user';
import { coorganizerCancel } from '@/lib/federation/outings';
import { rateLimit } from '@/lib/outings/rate-limit';
import { coorgResponse } from '@/lib/federation/coorg-http';

export const dynamic = 'force-dynamic';

/** Private (#1976). Cancels an outing from another server that I co-organise (signed `Delete(Event)` to the organiser's server). */
export async function POST(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  let user;
  try { user = await assertUser(); } catch (e) { return unauthorized(e); }
  if (!rateLimit(`remote-coorg:${user.id}`, 20, 60_000)) return Response.json({ error: 'rate_limited' }, { status: 429 });
  return coorgResponse(await coorganizerCancel(getDb().db, user.id, (await params).id));
}
