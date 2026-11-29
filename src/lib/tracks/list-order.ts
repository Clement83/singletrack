/** Order of the map panel list (#1817): my tracks first, then the most recently updated. */
type Orderable = { mine?: boolean; updatedAt?: number };

export function recentFirst(a: Orderable, b: Orderable): number {
  return (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
}

/** Stable: puts the user's own tracks before the others, keeping the given order inside each group. */
export function mineFirst<T extends Orderable>(list: T[]): T[] {
  return [...list.filter((t) => t.mine), ...list.filter((t) => !t.mine)];
}
