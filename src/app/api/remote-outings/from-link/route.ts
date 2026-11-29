import { getDb } from '@/db';
import { assertUser, unauthorized } from '@/lib/current-user';
import { rateLimit } from '@/lib/outings';
import { FROM_LINK_STATUS, joinFromLink } from '@/lib/federation/join-link';

export const dynamic = 'force-dynamic';

/**
 * Private (#1825). "Missing an outing? Add its link": body `{ link }`. A link of this server ⇒ `{ redirect }` to the local
 * path; a link of another server ⇒ claim + signed read (#1822/#1823), then `{ redirect: "/sorties/distante/<id>" }`.
 * 422 `linkUnknown` / `remoteServerUnsupported`, 404/410/409 from the organiser's server. The link is never logged.
 */
export async function POST(req: Request) {
  let user;
  try { user = await assertUser(); } catch (e) { return unauthorized(e); }
  if (!rateLimit(`fromlink:${user.id}`, 10, 60_000)) return Response.json({ error: 'tooManyRequests' }, { status: 429 });
  const body = (await req.json().catch(() => null)) as { link?: unknown } | null;
  const res = await joinFromLink(getDb().db, user.id, body?.link);
  if (!res.ok) return Response.json({ error: res.error }, { status: FROM_LINK_STATUS[res.error] });
  return Response.json({ redirect: res.redirect }, { headers: { 'Cache-Control': 'no-store' } });
}
