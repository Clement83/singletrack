import { getDb } from '@/db';
import { clientIp, rateLimit } from '@/lib/outings';
import { CLAIM_LINK_STATUS, claimFromPersonalLink } from '@/lib/federation/claim-links';

export const dynamic = 'force-dynamic';

/**
 * Public, no account (#1822). Personal link ⇒ claim for an account on another singletrack server: `{ claimUrl, eventUrl,
 * answer, joinUrl? }`. Body `{ target? }` = `me@server` or `server` (NodeInfo checked, `joinUrl` computed). Unknown ⇒ 404,
 * revoked ⇒ 410, already attached to an account ⇒ 409 `alreadyClaimed`. Rate-limited per IP.
 */
export async function POST(req: Request, { params }: { params: Promise<{ token: string }> }) {
  if (!rateLimit(`rclaim:${clientIp(req)}`, 10, 60_000)) return Response.json({ error: 'tooManyRequests' }, { status: 429 });
  const body = (await req.json().catch(() => null)) as { target?: unknown } | null;
  const res = await claimFromPersonalLink(getDb().db, (await params).token, body?.target);
  if (!res.ok) return Response.json({ error: res.error }, { status: CLAIM_LINK_STATUS[res.error] });
  // `ok: undefined` drops the flag from the JSON body.
  return Response.json({ ...res, ok: undefined }, { status: 201, headers: { 'Cache-Control': 'no-store' } });
}
