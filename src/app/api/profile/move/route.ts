import { getDb } from '@/db';
import { assertUser, unauthorized } from '@/lib/current-user';
import { cancelMove, confirmMove, defaultMoveDeps, moveState, startMove } from '@/lib/federation/move';

export const dynamic = 'force-dynamic';

const status = (error: string) => (error === 'tooManyRequests' ? 429 : error === 'alreadyMoved' || error === 'moveCooldown' ? 409 : 400);

/** Private (#1968, account merge step 2, from the OLD account). `GET` state; `POST {address}` emails a fresh code (main account must list this one in `alsoKnownAs`); `PUT {code}` moves; `DELETE` cancels. Open to a moved account (`allowMoved`). */
export async function GET() {
  let user;
  try { user = await assertUser({ allowMoved: true }); } catch (e) { return unauthorized(e); }
  return Response.json(moveState(getDb().db, user.id));
}

export async function POST(req: Request) {
  let user;
  try { user = await assertUser({ allowMoved: true }); } catch (e) { return unauthorized(e); }
  const body = (await req.json().catch(() => null)) as { address?: unknown } | null;
  const r = await startMove(getDb().db, user.id, body?.address, defaultMoveDeps());
  return r.ok ? Response.json({ address: r.address }) : Response.json({ error: r.error }, { status: status(r.error) });
}

export async function PUT(req: Request) {
  let user;
  try { user = await assertUser({ allowMoved: true }); } catch (e) { return unauthorized(e); }
  const body = (await req.json().catch(() => null)) as { code?: unknown } | null;
  const r = await confirmMove(getDb().db, user.id, body?.code, defaultMoveDeps());
  return r.ok ? Response.json({ address: r.address }) : Response.json({ error: r.error }, { status: status(r.error) });
}

export async function DELETE() {
  let user;
  try { user = await assertUser({ allowMoved: true }); } catch (e) { return unauthorized(e); }
  const r = cancelMove(getDb().db, user.id);
  return r.ok ? Response.json({ ok: true }) : Response.json({ error: r.error }, { status: 409 });
}
