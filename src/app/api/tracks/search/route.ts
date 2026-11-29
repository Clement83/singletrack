import { getDb } from '@/db';
import { readCacheHeaders, readViewer } from '@/lib/public-read';
import { searchTracksByName } from '@/lib/tracks';

export const dynamic = 'force-dynamic';

/**
 * #1819: `GET /api/tracks/search?q=` — name search (case/accent-insensitive) over every track visible to the viewer,
 * not only the displayed area. Readable without a session (public tracks only, #1589); invisible tracks never appear.
 * ≤ 20 results, mine first then most recent.
 */
export async function GET(req: Request) {
  const { user, rejected } = await readViewer(req);
  if (rejected) return rejected;
  const q = (new URL(req.url).searchParams.get('q') ?? '').slice(0, 100);
  const { tracks, total } = searchTracksByName(getDb().db, q, user?.id);
  return Response.json({ count: tracks.length, total, tracks }, { headers: readCacheHeaders(false, 0) });
}
