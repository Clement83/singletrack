import type { CoorgActionResult } from './outings';

/** HTTP answer of a co-organiser action (#1976): 404 unknown, 403 not a co-organiser, 409 closed, 422 invalid / federation off. */
export const coorgResponse = (r: CoorgActionResult) =>
  r.ok ? Response.json({ ok: true }) : Response.json({ error: r.error }, { status: r.error === 'not_found' ? 404 : r.error === 'forbidden' ? 403 : r.error === 'closed' ? 409 : 422 });
