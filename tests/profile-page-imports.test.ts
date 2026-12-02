import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

// #1990: /u/<id> crashed because the server page called `initialOf` imported from a 'use client' module (user-menu).
describe('profile page (#1990)', () => {
  it('server page imports no function from a client module', () => {
    const src = readFileSync('src/app/(private)/u/[id]/page.tsx', 'utf8');
    expect(src).not.toMatch(/from '@\/components\/user-menu'/);
    const m = src.match(/import \{ initialOf \} from '([^']+)'/);
    expect(m).toBeTruthy();
    const mod = readFileSync(`src/${m![1].replace('@/', '')}.ts`, 'utf8');
    expect(mod).not.toMatch(/^'use client'/);
  });
});
