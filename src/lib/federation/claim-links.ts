import { eq } from 'drizzle-orm';
import type { Db } from '@/db';
import { invitation, outing, remoteActor, type OutingRow } from '@/db/schema';
import { getOutingByOpenToken } from '@/lib/outings/service';
import { hashToken } from '@/lib/outings/tokens';
import { federationEnabled } from './config';
import { createClaim, parseJoinTarget, supportsJoinLink } from './claims';
import { originOf } from './nodeinfo';
import { outingObjectUrl } from './outings';

/**
 * Claims handed out from a link (#1822): `POST /api/i/<token>/remote-claim` (personal link) and
 * `POST /api/s/<openToken>/remote-claim` (group link). The answer tells the other server what to do next:
 * `claimUrl` (Join instrument), `eventUrl` (signed GET with `?claim=<code>`), `answer` (already given on the personal link:
 * sent back as is to attach without asking again, decision 8 of #1820) and, when a target was typed, `joinUrl` on that server.
 */

export type ClaimAnswer = 'pending' | 'yes' | 'maybe' | 'no';
export type ClaimLink = { claimUrl: string; eventUrl: string; answer: ClaimAnswer; joinUrl?: string };
export type ClaimLinkError = 'not_found' | 'revoked' | 'alreadyClaimed' | 'closed' | 'federationOff' | 'invalidAddress' | 'serverIncompatible';
export type ClaimLinkResult = ({ ok: true } & ClaimLink) | { ok: false; error: ClaimLinkError };

export const CLAIM_LINK_STATUS: Record<ClaimLinkError, number> = {
  not_found: 404, revoked: 410, alreadyClaimed: 409, closed: 409, federationOff: 404, invalidAddress: 422, serverIncompatible: 422,
};

export type ClaimLinkDeps = { supports: (domain: string) => Promise<boolean> };
const defaultDeps: ClaimLinkDeps = { supports: (...a) => supportsJoinLink(...a) };

/** `https://<their server>/rejoindre?uri=<Event>&claim=<claim URL>` (page of P2, #1823). */
export function joinUrlOn(domain: string, eventUrl: string, claimUrl: string | null, loginHint?: string | null): string | null {
  const origin = originOf(domain);
  // `login_hint` (#1991): the identifier typed here, so the person's own login arrives filled in.
  return origin ? `${origin}/rejoindre?uri=${encodeURIComponent(eventUrl)}${claimUrl ? `&claim=${encodeURIComponent(claimUrl)}` : ''}${loginHint ? `&login_hint=${encodeURIComponent(loginHint)}` : ''}` : null;
}

async function checkTarget(target: unknown, deps: ClaimLinkDeps): Promise<{ ok: true; t: ReturnType<typeof parseJoinTarget> } | { ok: false; error: ClaimLinkError }> {
  if (target == null || target === '') return { ok: true, t: null };
  const t = parseJoinTarget(target);
  if (!t) return { ok: false, error: 'invalidAddress' };
  if (!(await deps.supports(t.domain))) return { ok: false, error: 'serverIncompatible' };
  return { ok: true, t };
}

function finish(db: Db, o: OutingRow, invitationId: string | null, answer: ClaimAnswer, target: { handle: string | null; domain: string } | null, now: Date): ClaimLinkResult {
  const claim = createClaim(db, { outingId: o.id, invitationId, kind: invitationId ? 'personal' : 'group' }, now);
  const eventUrl = outingObjectUrl(o.id);
  const joinUrl = target ? joinUrlOn(target.domain, eventUrl, claim.url, target.handle ? `${target.handle}@${target.domain}` : null) ?? undefined : undefined;
  return { ok: true, claimUrl: claim.url, eventUrl, answer, ...(joinUrl ? { joinUrl } : {}) };
}

/**
 * Personal link: same rights as `/i` (unknown ⇒ 404, revoked ⇒ 410). Already attached to a local account, or to a remote
 * account other than the typed `target` ⇒ `alreadyClaimed`. An invitation already answered without an account stays claimable.
 */
export async function claimFromPersonalLink(db: Db, token: string, target: unknown, deps: ClaimLinkDeps = defaultDeps, now = new Date()): Promise<ClaimLinkResult> {
  if (!federationEnabled()) return { ok: false, error: 'federationOff' };
  if (typeof token !== 'string' || token.length < 20 || token.length > 100) return { ok: false, error: 'not_found' };
  const inv = db.select().from(invitation).where(eq(invitation.tokenHash, hashToken(token))).get();
  const o = inv && db.select().from(outing).where(eq(outing.id, inv.outingId)).get();
  if (!inv || !o) return { ok: false, error: 'not_found' };
  if (inv.revokedAt) return { ok: false, error: 'revoked' };
  if (o.status === 'cancelled') return { ok: false, error: 'closed' };
  const chk = await checkTarget(target, deps);
  if (!chk.ok) return chk;
  if (inv.userId) return { ok: false, error: 'alreadyClaimed' };
  if (inv.remoteActorId) {
    const a = db.select().from(remoteActor).where(eq(remoteActor.id, inv.remoteActorId)).get();
    const same = !!a && !!chk.t?.handle && a.handle.toLowerCase() === chk.t.handle && a.domain.toLowerCase() === chk.t.domain;
    if (!same) return { ok: false, error: 'alreadyClaimed' };
  }
  return finish(db, o, inv.id, inv.status, chk.t, now);
}

/** Group link: must still be enabled (disabled ⇒ 404). Each remote account gets its own invitation when its answer arrives. */
export async function claimFromGroupLink(db: Db, openToken: string, target: unknown, deps: ClaimLinkDeps = defaultDeps, now = new Date()): Promise<ClaimLinkResult> {
  if (!federationEnabled()) return { ok: false, error: 'federationOff' };
  const o = typeof openToken === 'string' && openToken.length <= 100 ? getOutingByOpenToken(db, openToken) : undefined;
  if (!o) return { ok: false, error: 'not_found' };
  if (o.status === 'cancelled') return { ok: false, error: 'closed' };
  const chk = await checkTarget(target, deps);
  if (!chk.ok) return chk;
  return finish(db, o, null, 'pending', chk.t, now);
}
