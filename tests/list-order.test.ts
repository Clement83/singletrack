import { describe, it, expect } from 'vitest';
import { mineFirst, recentFirst } from '@/lib/tracks/list-order';

describe('panel list order (#1817)', () => {
  const l = [
    { id: 'a', updatedAt: 10 },
    { id: 'b', updatedAt: 30, mine: true },
    { id: 'c', updatedAt: 20 },
    { id: 'd', updatedAt: 5, mine: true },
  ];
  it('my tracks first, then the most recent', () => {
    expect(mineFirst([...l].sort(recentFirst)).map((x) => x.id)).toEqual(['b', 'd', 'c', 'a']);
  });
  it('is stable inside each group and does not mutate', () => {
    const copy = [...l];
    expect(mineFirst(l).map((x) => x.id)).toEqual(['b', 'd', 'a', 'c']);
    expect(l).toEqual(copy);
  });
  it('missing dates sort last', () => {
    expect([{ id: 'x' }, { id: 'y', updatedAt: 1 }].sort(recentFirst).map((x) => x.id)).toEqual(['y', 'x']);
  });
});
