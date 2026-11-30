import { expect, test, type APIRequestContext } from '@playwright/test';

// #1881: welcome window of invitation links. Data created through the API with the test session, then the page is
// opened signed out (no cookie) and signed in.
async function createInvitation(request: APIRequestContext): Promise<string> {
  const coords: number[][] = [];
  for (let i = 0; i <= 40; i++) coords.push([6.05 + i * 0.0006, 43.3 + i * 0.0003, 100 + (i % 7) * 3]);
  const tr = await request.post('/api/tracks', { data: { name: 'Trace e2e accueil', geometry: { type: 'LineString', coordinates: coords }, waypoints: [], modes: [] } });
  expect(tr.status(), await tr.text()).toBe(201);
  const { slug: trackSlug } = await tr.json();
  const out = await request.post('/api/outings', { data: { trackSlug, title: 'Sortie accueil e2e', date: '2099-05-10', time: '08:30', meetingLat: 43.3, meetingLon: 6.05, level: 'sportif', ebike: 'no' } });
  expect(out.status(), await out.text()).toBe(201);
  const { slug } = await out.json();
  const inv = await request.post(`/api/outings/${slug}/invitations`, { data: { name: 'Camille' } });
  expect(inv.status()).toBe(201);
  return (await inv.json()).token as string;
}

test('lien d’invitation : fenêtre d’accueil pour un anonyme, absente pour un connecté, « invité » retenu', async ({ browser, request }) => {
  const token = await createInvitation(request);

  // Signed in: no window.
  const signed = await browser.newContext({ storageState: 'e2e/.auth/state.json' }).catch(() => null);
  if (signed) {
    const p = await signed.newPage();
    await p.goto(`/i/${token}`);
    await expect(p.getByRole('heading', { name: 'Sortie accueil e2e' }).first()).toBeVisible();
    await expect(p.getByTestId('invite-welcome')).toBeHidden();
    await signed.close();
  }

  // Signed out: window with the three choices.
  const anon = await browser.newContext({ storageState: { cookies: [], origins: [] }, extraHTTPHeaders: {} });
  const page = await anon.newPage();
  await page.goto(`/i/${token}`);
  const win = page.getByTestId('invite-welcome');
  await expect(win).toBeVisible();
  await expect(page.getByTestId('welcome-have-account')).toBeVisible();
  await expect(page.getByTestId('welcome-guest')).toBeVisible();
  const create = page.getByTestId('welcome-create');
  if (await create.count()) await expect(create).toHaveAttribute('href', `/login?next=${encodeURIComponent(`/i/${token}`)}`);

  // Guest: closes, stays closed after a reload, the no-account path is there.
  await page.getByTestId('welcome-guest').click();
  await expect(win).toBeHidden();
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Sortie accueil e2e' }).first()).toBeVisible();
  await expect(win).toBeHidden();
  await anon.close();
});
