/** Order of the map panel list (#1817): my tracks first, then the most recently updated. */
type Orderable = { mine?: boolean; updatedAt?: number };

export function recentFirst(a: Orderable, b: Orderable): number {
  return (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
}

/** Stable: puts the user's own tracks before the others, keeping the given order inside each group. */
export function mineFirst<T extends Orderable>(list: T[]): T[] {
  return [...list.filter((t) => t.mine), ...list.filter((t) => !t.mine)];
}

/** #1818: my most recently updated track (the "Plan" entry point of /sorties), `undefined` if none is mine. */
export function latestMine<T extends Orderable & { slug: string }>(list: T[]): T | undefined {
  return list.filter((t) => t.mine).sort(recentFirst)[0];
}

/** #1818: puts the track `slug` at the very top, keeping the rest in order. */
export function pinFirst<T extends { slug: string }>(list: T[], slug: string | null): T[] {
  if (!slug) return list;
  return [...list.filter((t) => t.slug === slug), ...list.filter((t) => t.slug !== slug)];
}
