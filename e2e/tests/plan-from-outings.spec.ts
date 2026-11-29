import { expect, test } from '@playwright/test';

// #1818: "New ride" on /sorties opens the map on my last track, first in the list, parameter cleared (mocked data).
const BLANK_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const mk = (slug: string, name: string, updatedAt: number, mine: boolean) => ({
  slug, name, source: 'drawn', difficulty: null, loop: false, distanceKm: 10, gainM: 100, start: [6.0, 43.3], bbox: [5.99, 43.29, 6.01, 43.31],
  status: 'published', massifs: [], updatedAt, ...(mine ? { mine: true } : {}),
});

test('Sorties → Nouvelle sortie : dernière trace en tête, paramètre retiré', async ({ page }) => {
  await page.route(/tile\.opentopomap\.org/, (r) => r.fulfill({ status: 200, contentType: 'image/png', body: BLANK_PNG }));
  const tracks = [mk('autre', 'Trace autre', 9000, false), mk('vieille', 'Ma vieille trace', 100, true), mk('derniere', 'Ma dernière trace', 500, true)];
  await page.route(/\/api\/tracks\?.*starts=1/, (r) => r.fulfill({ json: { tracks, total: 3 } }));
  await page.route(/\/api\/tracks\?.*mine=1/, (r) => r.fulfill({ json: { tracks: tracks.filter((t) => t.mine), total: 2 } }));
  await page.goto('/?plan=1');
  const first = page.locator('[data-slug]').first();
  await expect(first).toHaveAttribute('data-slug', 'derniere');
  await expect(first.getByRole('link', { name: /.+/ }).first()).toBeVisible();
  await expect.poll(() => new URL(page.url()).searchParams.has('plan')).toBe(false);
});
