import { describe, expect, it } from 'vitest';

// #2018: module-level default deps must not read exports of another federation module at load time
// (friends ↔ index ↔ alias/import/join-link import cycles).
describe('federation import cycles', () => {
  it.each(['friends', 'outings', 'join-link', 'alias', 'import', 'claim-links', 'remote-join', 'index'])(
    'loads %s first without a TDZ error',
    async (first) => {
      await expect(import(`@/lib/federation/${first}`)).resolves.toBeDefined();
    },
  );

  it('default deps are callable lazily', async () => {
    const { defaultJoinLinkDeps } = await import('@/lib/federation/join-link');
    expect(typeof defaultJoinLinkDeps.deliver).toBe('function');
    expect(typeof defaultJoinLinkDeps.fetchEvent).toBe('function');
  });
});
