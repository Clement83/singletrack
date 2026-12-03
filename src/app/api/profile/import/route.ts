import { getDb } from '@/db';
import { assertUser, unauthorized } from '@/lib/current-user';
import { importState, startImport } from '@/lib/federation/import';
import { rateLimit } from '@/lib/outings/rate-limit';

export const dynamic = 'force-dynamic';

/** Private (#1974, account merge, main account). `GET` = progress of the imports of the old account(s); `POST` = start / resume / re-run. */
export async function GET() {
  let user;
  try { user = await assertUser(); } catch (e) { return unauthorized(e); }
  return Response.json(importState(getDb().db, user.id));
}

export async function POST() {
  let user;
  try { user = await assertUser(); } catch (e) { return unauthorized(e); }
  if (!rateLimit(`import:${user.id}`, 6, 60_000)) return Response.json({ error: 'tooManyRequests' }, { status: 429 });
  const r = await startImport(getDb().db, user.id);
  return r.ok ? Response.json({ id: r.id }, { status: 202 }) : Response.json({ error: r.error }, { status: r.error === 'importNotMoved' ? 409 : 400 });
}
