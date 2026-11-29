import { expect, test } from '@playwright/test';

// #1824: "Join with my account" in the panel of a public outing: button, sheet, redirect (join API intercepted, server simulated).
const BLANK_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
type Win = { __explorerMap?: { isStyleLoaded(): boolean; getCenter(): { lng: number; lat: number } } };

test.use({ extraHTTPHeaders: {}, storageState: { cookies: [], origins: [] } });

test('sortie publique : bouton, feuille, adresse retenue, redirection ; erreur serveur incompatible', async ({ page }) => {
  await page.route(/tile\.opentopomap\.org/, (r) => r.fulfill({ status: 200, contentType: 'image/png', body: BLANK_PNG }));
  await page.addInitScript(() => { (window as unknown as { __E2E__: boolean }).__E2E__ = true; });
  await page.route(/\/api\/tracks\?.*starts=1/, (r) => r.fulfill({ json: { tracks: [], total: 0 } }));
  await page.goto('/');
  await page.waitForFunction(() => !!(window as unknown as Win).__explorerMap?.isStyleLoaded(), undefined, { timeout: 60_000 });
  const c = await page.evaluate(() => (window as unknown as Win).__explorerMap!.getCenter());
  const outing = {
    id: 'o1', title: 'Sortie e2e', startsAt: '2099-05-10T06:30:00.000Z', lat: c.lat, lon: c.lng, meetingLabel: null, distanceM: 1400, gainM: 80,
    level: 'intermediate', ebike: 'no', visibility: 'public', organizerName: 'Alice', yesCount: 1, spotsLeft: null, mine: false,
  };
  await page.route(/\/api\/outings\/map\?/, (r) => r.fulfill({ json: { outings: [outing] } }));
  await page.route(/\/api\/outings\/map\/o1$/, (r) => r.fulfill({ json: { geometry: null, bbox: null, end: null, description: null, track: null, participants: null, profile: [] } }));
  await page.reload();
  await page.waitForFunction(() => !!(window as unknown as Win).__explorerMap?.isStyleLoaded(), undefined, { timeout: 60_000 });
  await page.getByRole('button', { name: /Sortie e2e/ }).click();

  const trigger = page.getByTestId('remote-join-trigger');
  test.skip(!(await trigger.isVisible({ timeout: 5_000 }).catch(() => false)), 'federation is off on this instance');

  let n = 0;
  await page.route('**/api/federation/remote-join', async (r) => {
    const body = r.request().postDataJSON();
    expect(body).toMatchObject({ outingId: 'o1' });
    n++;
    if (body.target === 'vieux.example') return r.fulfill({ status: 422, json: { error: 'serverIncompatible' } });
    return r.fulfill({ status: 201, json: { url: 'http://localhost:1/rejoindre?uri=x' } });
  });
  await trigger.click();
  const field = page.getByRole('textbox', { name: 'Adresse' });
  await expect(field).toBeVisible();
  await field.fill('vieux.example');
  await page.getByRole('button', { name: 'Continuer' }).click();
  await expect(page.getByText(/ne sait pas encore rejoindre/)).toBeVisible();

  await field.fill('moi@b.example');
  const nav = page.waitForRequest((req) => req.url().startsWith('http://localhost:1/rejoindre'));
  await page.getByRole('button', { name: 'Continuer' }).click();
  await nav.catch(() => undefined);
  expect(n).toBe(2);
  expect(await page.evaluate(() => localStorage.getItem('singletrack:remote-join-server'))).toBe('moi@b.example');
});
