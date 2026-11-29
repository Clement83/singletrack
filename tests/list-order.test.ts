import { describe, it, expect } from 'vitest';
import { latestMine, mineFirst, pinFirst, recentFirst } from '@/lib/tracks/list-order';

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

describe('last track of /sorties (#1818)', () => {
  const l = [
    { slug: 'a', updatedAt: 99 },
    { slug: 'b', updatedAt: 30, mine: true },
    { slug: 'd', updatedAt: 50, mine: true },
  ];
  it('picks my most recently updated track, ignoring the others', () => {
    expect(latestMine(l)?.slug).toBe('d');
  });
  it('returns undefined without a track of mine', () => {
    expect(latestMine([{ slug: 'a', updatedAt: 1 }])).toBeUndefined();
  });
  it('pins a slug first and leaves the list alone otherwise', () => {
    expect(pinFirst(l, 'b').map((x) => x.slug)).toEqual(['b', 'a', 'd']);
    expect(pinFirst(l, null)).toBe(l);
  });
});
