import { getDb } from '@/db';
import { getAuth } from '@/lib/auth';
import { instanceDomain } from '@/lib/federation/config';
import { emailOfHandle, parseLoginIdentifier } from '@/lib/login-identifier';
import { clientIp, rateLimit } from '@/lib/outings';

export const dynamic = 'force-dynamic';

/**
 * Checks the code received after signing in with an identifier (#1991). Body `{ identifier, otp }`: the email is resolved here,
 * so the browser never learns it. Answers `{ user: { name } }` + session cookie, or Better Auth's `{ code }` error.
 */
export async function POST(req: Request) {
  const body = (await req.json().catch(() => null)) as { identifier?: unknown; otp?: unknown } | null;
  const id = parseLoginIdentifier(body?.identifier, instanceDomain());
  if (!id || id.kind !== 'handle' || typeof body?.otp !== 'string') return Response.json({ code: 'INVALID_OTP' }, { status: 400 });
  if (!rateLimit(`login-verify:${clientIp(req)}`, 10, 60_000)) return Response.json({ code: 'RATE_LIMITED' }, { status: 429 });
  const email = emailOfHandle(getDb().db, id.handle);
  if (!email) return Response.json({ code: 'INVALID_OTP' }, { status: 400 });
  const res = await getAuth().api.signInEmailOTP({ body: { email, otp: body.otp }, headers: req.headers, asResponse: true });
  if (!res.ok) {
    const err = (await res.json().catch(() => ({}))) as { code?: string };
    return Response.json({ code: err.code }, { status: res.status });
  }
  const data = (await res.json().catch(() => ({}))) as { user?: { name?: string } };
  const out = Response.json({ user: { name: data.user?.name ?? '' } }, { headers: { 'Cache-Control': 'no-store' } });
  for (const c of res.headers.getSetCookie()) out.headers.append('set-cookie', c);
  return out;
}
