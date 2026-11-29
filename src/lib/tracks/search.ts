import { and, eq } from 'drizzle-orm';
import type { Db } from '@/db';
import { track } from '@/db/schema';
import { recentFirst } from './list-order';
import { trackVisibleSql, type TrackStart } from './query';

/** #1819: maximum number of results of the panel's name search. */
export const TRACK_SEARCH_MAX = 20;

/** Lower case without accents (NFD), whitespace collapsed: "Tour du Fenouillet" ≈ "tour du fénouillet". */
export function normalizeName(s: string): string {
  return s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
}

export type TrackSearchResult = TrackStart & { bbox: [number, number, number, number] };

/**
 * Name search over **every** track the viewer can see (#1819, access rule #1588: published + `trackVisibleSql`,
 * drafts excluded), not only the displayed area. Case- and accent-insensitive (SQLite `lower()` is ASCII only,
 * hence the filter in JS over the light columns). Mine first, then the most recently updated; ≤ `TRACK_SEARCH_MAX`.
 */
export function searchTracksByName(db: Db, q: string, userId?: string | null): { tracks: TrackSearchResult[]; total: number } {
  const needle = normalizeName(q);
  if (!needle) return { tracks: [], total: 0 };
  const rows = db
    .select({
      slug: track.slug, name: track.name, source: track.source, difficulty: track.difficulty, loop: track.loop,
      distanceM: track.distanceM, elevationGainM: track.elevationGainM, startLon: track.startLon, startLat: track.startLat,
      bboxMinLon: track.bboxMinLon, bboxMinLat: track.bboxMinLat, bboxMaxLon: track.bboxMaxLon, bboxMaxLat: track.bboxMaxLat,
      updatedAt: track.updatedAt, status: track.status, visibility: track.visibility, createdBy: track.createdBy,
    })
    .from(track)
    .where(and(eq(track.status, 'published'), trackVisibleSql(userId)))
    .all()
    .filter((r) => normalizeName(r.name).includes(needle));
  const all: (TrackSearchResult & { mine?: boolean })[] = rows.map((r) => {
    const mine = !!userId && r.createdBy === userId;
    return {
      slug: r.slug, name: r.name, source: r.source, difficulty: r.difficulty, loop: r.loop,
      distanceKm: r.distanceM / 1000, gainM: r.elevationGainM, start: [r.startLon, r.startLat] as [number, number],
      bbox: [r.bboxMinLon, r.bboxMinLat, r.bboxMaxLon, r.bboxMaxLat] as [number, number, number, number],
      status: r.status, updatedAt: r.updatedAt.getTime(),
      ...(mine ? { mine: true, ...(r.visibility ? { visibility: r.visibility } : {}) } : {}),
    };
  });
  all.sort((a, b) => Number(!!b.mine) - Number(!!a.mine) || recentFirst(a, b));
  return { tracks: all.slice(0, TRACK_SEARCH_MAX) as TrackSearchResult[], total: all.length };
}
