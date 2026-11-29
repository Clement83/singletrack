import { getDb } from '@/db';
import { clientIp, rateLimit } from '@/lib/outings';
import { CLAIM_LINK_STATUS, claimFromGroupLink } from '@/lib/federation/claim-links';

export const dynamic = 'force-dynamic';

/**
 * Public, no account (#1822). Group link (`[slug]` = open-link token) ⇒ claim for an account on another singletrack server:
 * `{ claimUrl, eventUrl, answer: 'pending', joinUrl? }`. Body `{ target? }` as for the personal link. Disabled ⇒ 404.
 */
export async function POST(req: Request, { params }: { params: Promise<{ slug: string }> }) {
  if (!rateLimit(`rclaim:${clientIp(req)}`, 10, 60_000)) return Response.json({ error: 'tooManyRequests' }, { status: 429 });
  const body = (await req.json().catch(() => null)) as { target?: unknown } | null;
  const res = await claimFromGroupLink(getDb().db, (await params).slug, body?.target);
  if (!res.ok) return Response.json({ error: res.error }, { status: CLAIM_LINK_STATUS[res.error] });
  // `ok: undefined` drops the flag from the JSON body.
  return Response.json({ ...res, ok: undefined }, { status: 201, headers: { 'Cache-Control': 'no-store' } });
}
