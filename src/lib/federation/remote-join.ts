import { eq } from 'drizzle-orm';
import type { Db } from '@/db';
import { outing } from '@/db/schema';
import { federationEnabled, instanceDomain } from './config';
import { claimFromGroupLink, claimFromPersonalLink, joinUrlOn, type ClaimLinkDeps } from './claim-links';
import { parseJoinTarget, supportsJoinLink } from './claims';
import { outingObjectUrl } from './outings';

/**
 * "Join with my account" (#1824, epic #1820, P3): one entry for the three places that offer it (personal link, group link,
 * public outing of the map). Returns the URL to open on the person's server (`/rejoindre?uri=…[&claim=…]`, #1823).
 */

export type RemoteJoinInput = { target?: unknown; token?: unknown; openToken?: unknown; outingId?: unknown };
export type RemoteJoinError =
  | 'not_found' | 'revoked' | 'alreadyClaimed' | 'closed' | 'federationOff' | 'invalidAddress' | 'serverIncompatible' | 'sameServer' | 'invalidRequest';
export type RemoteJoinResult = { ok: true; url: string } | { ok: false; error: RemoteJoinError };

export const REMOTE_JOIN_STATUS: Record<RemoteJoinError, number> = {
  not_found: 404, revoked: 410, alreadyClaimed: 409, closed: 409, federationOff: 404, invalidAddress: 422, serverIncompatible: 422, sameServer: 422, invalidRequest: 400,
};

const defaultDeps: ClaimLinkDeps = { supports: (...a) => supportsJoinLink(...a) };

export async function remoteJoin(db: Db, input: RemoteJoinInput, deps: ClaimLinkDeps = defaultDeps): Promise<RemoteJoinResult> {
  if (!federationEnabled()) return { ok: false, error: 'federationOff' };
  const given = [input.token, input.openToken, input.outingId].filter((v) => v !== undefined && v !== null);
  if (given.length !== 1 || typeof given[0] !== 'string') return { ok: false, error: 'invalidRequest' };
  const t = parseJoinTarget(input.target);
  if (!t) return { ok: false, error: 'invalidAddress' };
  if (t.domain === instanceDomain()) return { ok: false, error: 'sameServer' };

  if (typeof input.token === 'string') {
    const r = await claimFromPersonalLink(db, input.token, input.target, deps);
    return r.ok && r.joinUrl ? { ok: true, url: r.joinUrl } : r.ok ? { ok: false, error: 'invalidAddress' } : r;
  }
  if (typeof input.openToken === 'string') {
    const r = await claimFromGroupLink(db, input.openToken, input.target, deps);
    return r.ok && r.joinUrl ? { ok: true, url: r.joinUrl } : r.ok ? { ok: false, error: 'invalidAddress' } : r;
  }
  // Public outing of the map: no claim, the Event is readable by any signed server; it must be public and not cancelled.
  const o = db.select().from(outing).where(eq(outing.id, input.outingId as string)).get();
  if (!o || o.visibility !== 'public') return { ok: false, error: 'not_found' };
  if (o.status === 'cancelled') return { ok: false, error: 'closed' };
  if (!(await deps.supports(t.domain))) return { ok: false, error: 'serverIncompatible' };
  const url = joinUrlOn(t.domain, outingObjectUrl(o.id), null, t.handle ? `${t.handle}@${t.domain}` : null);
  return url ? { ok: true, url } : { ok: false, error: 'invalidAddress' };
}
