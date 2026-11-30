import { describe, expect, it } from 'vitest';
import { dismissWelcome, isWelcomeDismissed, loginNext, shouldShowWelcome, welcomeStorageKey } from '@/lib/outings/invite-welcome';

const base = { signedIn: false, attached: false, answered: false, closed: false, cancelled: false };
function store() {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
}

describe('invite welcome (#1881)', () => {
  it('shows for a signed-out visitor of a fresh invitation', () => expect(shouldShowWelcome(base)).toBe(true));
  it.each([{ signedIn: true }, { attached: true }, { answered: true }, { closed: true }, { cancelled: true }])('hidden when %o', (o) => {
    expect(shouldShowWelcome({ ...base, ...o })).toBe(false);
  });
  it('remembers "guest" per link', () => {
    const s = store();
    expect(isWelcomeDismissed('a', s)).toBe(false);
    dismissWelcome('a', s);
    expect(isWelcomeDismissed('a', s)).toBe(true);
    expect(isWelcomeDismissed('b', s)).toBe(false);
    expect(welcomeStorageKey('a')).toContain('a');
  });
  it('survives a broken storage', () => {
    const bad = { getItem: () => { throw new Error('x'); }, setItem: () => { throw new Error('x'); } };
    expect(isWelcomeDismissed('a', bad)).toBe(false);
    expect(() => dismissWelcome('a', bad)).not.toThrow();
    expect(isWelcomeDismissed('a', null)).toBe(false);
  });
  it('login return path', () => expect(loginNext('/i/abc')).toBe('/login?next=%2Fi%2Fabc'));
});
