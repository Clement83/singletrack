import { getDb } from '@/db';
import { assertUser, unauthorized } from '@/lib/current-user';
import { federationEnabled } from '@/lib/federation/config';
import { confirmAlias, listAliases, pendingAlias, startAlias } from '@/lib/federation/alias';

export const dynamic = 'force-dynamic';

const status = (error: string) => (error === 'tooManyRequests' ? 429 : error === 'aliasExists' || error === 'aliasLimit' ? 409 : 400);

/** Private (#1965). `GET` → `{ aliases, pending, federation }`; `POST {address}` sends a fresh email code; `PUT {code}` confirms and records the alias. */
export async function GET() {
  let user;
  try { user = await assertUser(); } catch (e) { return unauthorized(e); }
  const { db } = getDb();
  return Response.json({ aliases: listAliases(db, user.id), pending: pendingAlias(db, user.id), federation: federationEnabled() });
}

export async function POST(req: Request) {
  let user;
  try { user = await assertUser(); } catch (e) { return unauthorized(e); }
  const body = (await req.json().catch(() => null)) as { address?: unknown } | null;
  const r = await startAlias(getDb().db, user.id, body?.address);
  return r.ok ? Response.json({ address: r.address }) : Response.json({ error: r.error }, { status: status(r.error) });
}

export async function PUT(req: Request) {
  let user;
  try { user = await assertUser(); } catch (e) { return unauthorized(e); }
  const body = (await req.json().catch(() => null)) as { code?: unknown } | null;
  const r = confirmAlias(getDb().db, user.id, body?.code);
  return r.ok ? Response.json({ address: r.address }) : Response.json({ error: r.error }, { status: 400 });
}
