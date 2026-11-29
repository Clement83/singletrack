import { and, eq, isNull, lt } from 'drizzle-orm';
import type { Db } from '@/db';
import { invitation, outing, outingClaim, type OutingRow } from '@/db/schema';
import { hashToken, newToken } from '@/lib/outings/tokens';
import { publicOrigin } from './config';
import { originOf, serverAnnounces } from './nodeinfo';

/**
 * Claim tokens (#1822, epic #1820, docs/federation.md §13). Following a personal link (`/i/<token>`) or a group link
 * (`/s/<openToken>`), a person with an account on another singletrack server gets a **claim**: a 256-bit code, 15 min,
 * single use, of which only the SHA-256 is stored. Its URL `https://<here>/ap/claims/<code>` travels:
 * - in the signed GET of the `Event` (`/ap/outings/<id>?claim=<code>`) so their server can read a non-public outing;
 * - as the `instrument` of their `Join` / `TentativeAccept` / `Leave`, which then proves they followed the link (no friendship
 *   needed). Personal link: the invitation row gets that remote actor; group link: a new `remote` invitation.
 * The claim is consumed only by an accepted answer. The plain `/i/<token>` link never leaves this server.
 */

export const JOIN_LINK_FEATURE = 'singletrack:join-link';
export const CLAIM_TTL_MS = 15 * 60_000;
export type ClaimKind = 'personal' | 'group';
export type ClaimRow = typeof outingClaim.$inferSelect;

const CLAIM_PATH = /^\/ap\/claims\/([A-Za-z0-9_-]{43})$/;
const CODE = /^[A-Za-z0-9_-]{43}$/;

export const claimUrlOf = (code: string) => `${publicOrigin()}/ap/claims/${code}`;

/** Plain code from the code itself or from its URL **on this server**; null otherwise. */
export function claimCode(codeOrUrl: string | null | undefined): string | null {
  if (typeof codeOrUrl !== 'string') return null;
  if (CODE.test(codeOrUrl)) return codeOrUrl;
  try {
    const u = new URL(codeOrUrl);
    return u.origin === publicOrigin() && !u.search ? CLAIM_PATH.exec(u.pathname)?.[1] ?? null : null;
  } catch { return null; }
}

/** Expired claims (used or not) are deleted: they no longer prove anything. */
export function pruneClaims(db: Db, now = new Date()): number {
  return db.delete(outingClaim).where(lt(outingClaim.expiresAt, now)).run().changes;
}

export function createClaim(
  db: Db, input: { outingId: string; invitationId?: string | null; kind: ClaimKind }, now = new Date(),
): { code: string; url: string } {
  pruneClaims(db, now);
  const code = newToken();
  db.insert(outingClaim).values({
    codeHash: hashToken(code), outingId: input.outingId, invitationId: input.kind === 'personal' ? input.invitationId ?? null : null,
    kind: input.kind, expiresAt: new Date(now.getTime() + CLAIM_TTL_MS), createdAt: now,
  }).run();
  return { code, url: claimUrlOf(code) };
}

/**
 * Valid claim (not expired, not used, outing not cancelled, group link still enabled, personal invitation still there) with
 * its outing; null otherwise. The invitation's revocation is checked by the caller (an answer then gets `forbidden`).
 */
export function readClaim(db: Db, codeOrUrl: string | null | undefined, now = new Date()): { claim: ClaimRow; outing: OutingRow } | null {
  const code = claimCode(codeOrUrl);
  if (!code) return null;
  const claim = db.select().from(outingClaim).where(eq(outingClaim.codeHash, hashToken(code))).get();
  if (!claim || claim.usedAt || claim.expiresAt.getTime() <= now.getTime()) return null;
  const o = db.select().from(outing).where(eq(outing.id, claim.outingId)).get();
  if (!o || o.status === 'cancelled') return null;
  if (claim.kind === 'group' && !o.openLinkEnabled) return null;
  if (claim.kind === 'personal' && (!claim.invitationId || !db.select({ id: invitation.id }).from(invitation).where(eq(invitation.id, claim.invitationId)).get())) return null;
  return { claim, outing: o };
}

/** Single use: only one consumption goes through (`used_at IS NULL` condition). */
export function consumeClaim(db: Db, claimId: string, remoteActorId: string, now = new Date()): boolean {
  return db.update(outingClaim).set({ usedAt: now, usedByActorId: remoteActorId })
    .where(and(eq(outingClaim.id, claimId), isNull(outingClaim.usedAt))).run().changes === 1;
}

/** Does the server of `moi@b.example` / `b.example` announce joining from a link? (NodeInfo, positive answer cached 1 h.) */
export async function supportsJoinLink(domain: string): Promise<boolean> {
  const origin = originOf(domain);
  return origin ? serverAnnounces(origin, JOIN_LINK_FEATURE) : false;
}

/** Target typed by the person: `moi@b.example`, `@moi@b.example` or `b.example` ⇒ `{ handle, domain }`; null if unusable. */
export function parseJoinTarget(raw: unknown): { handle: string | null; domain: string } | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim().replace(/^@/, '');
  if (!s || s.length > 300) return null;
  const at = s.lastIndexOf('@');
  const handle = at > 0 ? s.slice(0, at).toLowerCase() : null;
  const domain = (at >= 0 ? s.slice(at + 1) : s).toLowerCase().replace(/\/+$/, '');
  if (handle !== null && !/^[a-z0-9_.-]{1,60}$/.test(handle)) return null;
  if (!/^[a-z0-9.-]+(:\d{1,5})?$/.test(domain) || (!domain.includes('.') && !domain.includes(':'))) return null;
  return { handle, domain };
}
