import { and, eq } from 'drizzle-orm';
import { isIP } from 'node:net';
import { signRequest } from '@fedify/fedify';
import { Event } from '@fedify/vocab';
import type { Db } from '@/db';
import { remoteOuting, remoteResponse } from '@/db/schema';
import { federationEnabled, publicOrigin } from './config';
import { getFederation } from './index';
import { ensureHandle } from './handle';
import { isDomainBlocked } from './moderation';
import { readBounded } from './nodeinfo';
import { defaultOutingDeps, onEvent, parseEvent, respondRemote, type EventData, type OutingFedDeps } from './outings';
import { upsertRemoteActor } from './remote-actors';
import type { Actor } from '@fedify/vocab';

/**
 * Joining an outing from a link with an account on this server (#1823, epic #1820, guest's server = B). The organiser's
 * server (A) handed out a claim; this reads the Event with it (signed GET, my own key), caches it like any received
 * `Event`, and creates my `remote_response` (`pending`, or the answer A already knew), then sends the answer with the claim
 * as `instrument` when there is one. Idempotent: an existing row is left as it is.
 */

export type JoinLinkError = 'invalid' | 'sameHostRequired' | 'blocked' | 'federationOff' | 'unreadable' | 'expired';
export type JoinLinkResult = { ok: true; id: string } | { ok: false; error: JoinLinkError };
export type ResolvedActor = { actorUrl: string; handle: string; displayName: string | null; inboxUrl: string; sharedInboxUrl: string | null };
export type JoinAnswer = 'pending' | 'yes' | 'maybe' | 'no';

export type JoinLinkDeps = OutingFedDeps & {
  /** Signed GET of the Event with `?claim=<code>`: the data, `'gone'` (404/410: expired or used) or null (unreadable). */
  fetchEvent: (handle: string, eventUrl: string) => Promise<EventData | 'gone' | null>;
  lookupActor: (actorUrl: string) => Promise<ResolvedActor | null>;
};

const EVENT_MAX_BYTES = 600_000;

const devHttp = () => process.env.FEDERATION_DEV_HTTP === '1';

/** A host that is clearly local / private (IP literal or reserved name). DNS names are not resolved here. */
export function privateHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal') || !h.includes('.') && !isIP(h)) return true;
  const v = isIP(h);
  if (v === 4) {
    const [a, b] = h.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  if (v === 6) return h === '::1' || h === '::' || /^f[cd]/.test(h) || h.startsWith('fe80') || h.startsWith('::ffff:');
  return false;
}

function parseUrl(raw: unknown): URL | null {
  if (typeof raw !== 'string' || raw.length > 400) return null;
  try {
    const u = new URL(raw);
    if (u.username || u.password) return null;
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && devHttp())) return null;
    if (!devHttp() && privateHost(u.hostname)) return null;
    return u;
  } catch { return null; }
}

/** `claim=<URL>`: the code is its last path segment, kept on the event URL as `?claim=`. */
function eventUrlWithClaim(uri: URL, claim: URL): string {
  const code = claim.pathname.split('/').filter(Boolean).pop() ?? '';
  const u = new URL(uri.href);
  u.searchParams.set('claim', code);
  return u.href;
}

export async function resolveJoinTarget(
  db: Db, userId: string, uri: unknown, claimUrl: unknown, answer: unknown = null, deps: JoinLinkDeps = defaultJoinLinkDeps,
): Promise<JoinLinkResult> {
  if (!federationEnabled()) return { ok: false, error: 'federationOff' };
  // No claim: public outing of the map (#1824), read without one.
  const noClaim = claimUrl === undefined || claimUrl === null || claimUrl === '';
  const u = parseUrl(uri), c = noClaim ? null : parseUrl(claimUrl);
  if (!u || (!noClaim && !c)) return { ok: false, error: 'invalid' };
  if (c && u.host !== c.host) return { ok: false, error: 'sameHostRequired' };
  if (u.origin === new URL(publicOrigin()).origin) return { ok: false, error: 'invalid' }; // a link to my own server
  if (isDomainBlocked(db, u.host)) return { ok: false, error: 'blocked' };
  const given: JoinAnswer = answer === 'yes' || answer === 'maybe' || answer === 'no' ? answer : 'pending';

  // Already cached and answered: idempotent, nothing to fetch again.
  const known = db.select({ id: remoteOuting.id }).from(remoteOuting).where(eq(remoteOuting.objectUrl, u.href)).get();
  const had = known && db.select().from(remoteResponse).where(and(eq(remoteResponse.remoteOutingId, known.id), eq(remoteResponse.userId, userId))).get();
  if (known && had) return { ok: true, id: known.id };

  const handle = ensureHandle(db, userId);
  if (!handle) return { ok: false, error: 'federationOff' };
  const data = await deps.fetchEvent(handle, c ? eventUrlWithClaim(u, c) : u.href);
  if (data === 'gone') return { ok: false, error: 'expired' };
  if (!data) return { ok: false, error: 'unreadable' };
  // The Event must be that of the link and of an actor of the same server.
  const actorUrl = parseUrl(data.actorUrl);
  if (data.objectUrl !== u.href || !actorUrl || actorUrl.host !== u.host) return { ok: false, error: 'unreadable' };
  const resolved = await deps.lookupActor(actorUrl.href);
  if (!resolved || resolved.actorUrl !== actorUrl.href) return { ok: false, error: 'unreadable' };
  upsertRemoteActor(db, resolved);
  const cached = onEvent(db, resolved.actorUrl, data, []);
  if (!cached) return { ok: false, error: isDomainBlocked(db, u.host) ? 'blocked' : 'unreadable' };

  db.insert(remoteResponse).values({ remoteOutingId: cached.id, userId, answer: 'pending', state: 'none', claimUrl: c?.href ?? null }).onConflictDoNothing().run();
  const row = db.select().from(remoteResponse).where(and(eq(remoteResponse.remoteOutingId, cached.id), eq(remoteResponse.userId, userId))).get()!;
  // Answer already given on the organiser's side: sent at once with the claim, nothing asked again (decision 8 of #1820).
  if (row.answer === 'pending' && given !== 'pending') await respondRemote(db, userId, cached.id, given, deps);
  return { ok: true, id: cached.id };
}

/** Signed GET (my key), no redirect, 15 s, bounded size; 404/410 ⇒ `'gone'`. */
export const fetchEventWithFedify: JoinLinkDeps['fetchEvent'] = async (handle, eventUrl) => {
  const ctx = getFederation().createContext(new URL(publicOrigin()), undefined);
  const [pair] = await ctx.getActorKeyPairs(handle);
  if (!pair) return null;
  const req = await signRequest(new Request(eventUrl, { headers: { accept: 'application/activity+json' } }), pair.privateKey, pair.keyId);
  const res = await fetch(req, { redirect: 'error', signal: AbortSignal.timeout(15_000) }).catch(() => null);
  if (!res) return null;
  if (res.status === 404 || res.status === 410) return 'gone';
  if (!res.ok) return null;
  const text = await readBounded(res, EVENT_MAX_BYTES);
  if (!text) return null;
  try {
    const ev = await Event.fromJsonLd(JSON.parse(text), { documentLoader: await ctx.getDocumentLoader({ identifier: handle }), contextLoader: ctx.contextLoader });
    return await parseEvent(ev);
  } catch { return null; }
};

export const defaultJoinLinkDeps: JoinLinkDeps = { ...defaultOutingDeps, fetchEvent: fetchEventWithFedify, lookupActor: lookupActorWithFedify };

/** The organiser's actor, read by its URL (Fedify, bounded to 8 s). */
export async function lookupActorWithFedify(actorUrl: string): Promise<ResolvedActor | null> {
  try {
    const ctx = getFederation().createContext(new URL(publicOrigin()), undefined);
    const a = (await Promise.race([ctx.lookupObject(new URL(actorUrl)), new Promise<null>((r) => setTimeout(() => r(null), 8000))])) as Actor | null;
    if (!a || !('inboxId' in a) || !a.id || !a.inboxId) return null;
    return {
      actorUrl: a.id.href, handle: a.preferredUsername?.toString() ?? new URL(actorUrl).pathname.split('/').pop() ?? 'unknown',
      displayName: a.name?.toString() ?? null, inboxUrl: a.inboxId.href, sharedInboxUrl: a.endpoints?.sharedInbox?.href ?? null,
    };
  } catch { return null; }
}
