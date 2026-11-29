import { getNodeInfo } from '@fedify/fedify';

/**
 * Features announced by other singletrack servers in their NodeInfo (`metadata.features`): checked before sending them
 * something they may not understand (#1775 ridden tracks, #1822 joining from a link).
 */

/** Reads a body up to `max` bytes; null beyond (the rest is not downloaded). */
export async function readBounded(res: Response, max: number): Promise<string | null> {
  const len = Number(res.headers.get('content-length') ?? '0');
  if (len > max || !res.body) return null;
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) { await reader.cancel().catch(() => {}); return null; }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function announcesFeature(nodeInfo: unknown, feature: string): boolean {
  const features = (nodeInfo as { metadata?: { features?: unknown } } | null | undefined)?.metadata?.features;
  return Array.isArray(features) && features.includes(feature);
}

/** Development only (`FEDERATION_DEV_HTTP=1`): `/.well-known/nodeinfo` then the 2.x document, bounded reads, no redirect. */
async function devNodeInfo(origin: string): Promise<unknown> {
  const get = async (url: string) => {
    const res = await fetch(url, { headers: { accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(8_000) }).catch(() => null);
    const text = res?.ok ? await readBounded(res, 256_000) : null;
    try { return text ? JSON.parse(text) : null; } catch { return null; }
  };
  const wk = (await get(`${origin}/.well-known/nodeinfo`)) as { links?: { rel?: string; href?: string }[] } | null;
  const href = wk?.links?.find((l) => l.rel?.startsWith('http://nodeinfo.diaspora.software/ns/schema/2.'))?.href;
  return href && new URL(href).origin === origin ? get(href) : null;
}

type G = typeof globalThis & { __singletrackNodeInfoFeatures?: Map<string, number> };
const SUPPORT_TTL_MS = 3600_000;

/** Does the server at `origin` announce `feature`? Only a positive answer is cached (one hour): an upgrade is seen next time. */
export async function serverAnnounces(origin: string, feature: string): Promise<boolean> {
  const g = globalThis as G;
  const cache = (g.__singletrackNodeInfoFeatures ??= new Map());
  const key = `${origin} ${feature}`;
  const at = cache.get(key);
  if (at && Date.now() - at < SUPPORT_TTL_MS) return true;
  // Fedify refuses private addresses (production protection); the development flag (two local instances) reads it directly.
  const info = process.env.FEDERATION_DEV_HTTP === '1' ? await devNodeInfo(origin) : await getNodeInfo(origin, { parse: 'none' }).catch(() => undefined);
  const ok = announcesFeature(info, feature);
  if (ok) cache.set(key, Date.now());
  return ok;
}

/** `b.example`, `https://b.example` or any URL on it ⇒ origin (`http` only with the development flag). Null if unusable. */
export function originOf(domainOrUrl: string): string | null {
  const raw = domainOrUrl.trim();
  if (!raw || raw.length > 300) return null;
  try {
    const u = new URL(raw.includes('://') ? raw : `${process.env.FEDERATION_DEV_HTTP === '1' ? 'http' : 'https'}://${raw}`);
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && process.env.FEDERATION_DEV_HTTP === '1')) return null;
    return u.origin;
  } catch { return null; }
}
