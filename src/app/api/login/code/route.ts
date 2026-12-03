import { getDb } from '@/db';
import { getAuth, NEXT_HEADER } from '@/lib/auth';
import { instanceDomain } from '@/lib/federation/config';
import { emailOfHandle, parseLoginIdentifier } from '@/lib/login-identifier';
import { clientIp, rateLimit } from '@/lib/outings';
import { safeNext } from '@/lib/safe-next';

export const dynamic = 'force-dynamic';

/**
 * Sign-in code by email OR identifier (#1991). Body `{ identifier, next? }`. Answers `{ mode: 'email' | 'handle' }`, never an
 * email. An identifier sends the code to the account's email (the page then verifies through `/api/login/verify`).
 * 422 `invalidEmail`, 404 `unknownIdentifier` (identifiers are public), 429. Limits: per IP and per identifier.
 */
export async function POST(req: Request) {
  const body = (await req.json().catch(() => null)) as { identifier?: unknown; next?: unknown } | null;
  const id = parseLoginIdentifier(body?.identifier, instanceDomain());
  if (!id) return Response.json({ code: 'INVALID_EMAIL' }, { status: 422 });
  const key = id.kind === 'handle' ? id.handle : id.email;
  if (!rateLimit(`login-ip:${clientIp(req)}`, 10, 3_600_000) || !rateLimit(`login-id:${key}`, 5, 3_600_000))
    return Response.json({ code: 'RATE_LIMITED' }, { status: 429 });
  let email: string;
  if (id.kind === 'handle') {
    const found = emailOfHandle(getDb().db, id.handle);
    if (!found) return Response.json({ code: 'UNKNOWN_IDENTIFIER' }, { status: 404 });
    email = found;
  } else email = id.email;
  const headers = new Headers(req.headers);
  const next = safeNext(body?.next);
  if (next) headers.set(NEXT_HEADER, next); else headers.delete(NEXT_HEADER);
  try {
    await getAuth().api.sendVerificationOTP({ body: { email, type: 'sign-in' }, headers });
  } catch {
    return Response.json({ code: 'GENERIC' }, { status: 500 });
  }
  return Response.json({ mode: id.kind }, { headers: { 'Cache-Control': 'no-store' } });
}
