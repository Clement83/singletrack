import { getDb } from '@/db';
import { clientIp, rateLimit } from '@/lib/outings';
import { REMOTE_JOIN_STATUS, remoteJoin } from '@/lib/federation/remote-join';

export const dynamic = 'force-dynamic';

/**
 * Public, no account (#1824). "Join with my account": body `{ target, token? | openToken? | outingId? }` (exactly one of the
 * three: personal link, group link, public outing of the map). `target` = `me@server` or `server`. Answers `{ url }`, the page
 * `/rejoindre` of that server, which the client opens. 404 unknown / not public, 410 revoked, 409 already attached,
 * 422 `invalidAddress` / `serverIncompatible` / `sameServer`. Rate-limited per IP.
 */
export async function POST(req: Request) {
  if (!rateLimit(`rjoin:${clientIp(req)}`, 10, 60_000)) return Response.json({ error: 'tooManyRequests' }, { status: 429 });
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body !== 'object') return Response.json({ error: 'invalidRequest' }, { status: 400 });
  const res = await remoteJoin(getDb().db, body);
  if (!res.ok) return Response.json({ error: res.error }, { status: REMOTE_JOIN_STATUS[res.error] });
  return Response.json({ url: res.url }, { status: 201, headers: { 'Cache-Control': 'no-store' } });
}
