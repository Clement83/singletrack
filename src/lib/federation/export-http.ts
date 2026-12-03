import { statSync } from 'node:fs';
import { Readable } from 'node:stream';
import { getDb } from '@/db';
import { parseRange } from '@/lib/outings/video-http';
import { clientIp, rateLimit } from '@/lib/outings/rate-limit';
import { fileRange } from '@/lib/outings/videos';
import { markExportRead } from './cleanup';
import { federationEnabled, publicOrigin } from './config';
import { EXPORT_RATE_PER_MIN, exportAccess, exportManifest, exportMediaFile, exportPage, isExportCollection, type ExportAccess } from './export';

/**
 * HTTP layer of the export of a moved account (#1971): `/ap/export/<handle>` (manifest), `/ap/export/<handle>/<collection>`
 * (pages, `?after=`) and `/ap/export/<handle>/media/<id>` (file, HTTP `Range`). The signature is verified on **every** request.
 * Never cached, never indexed.
 */
export type SignerOf = (req: Request) => Promise<string | null>;
type Params = Promise<Record<string, string>>;

const HEADERS = { 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' };
const json = (body: unknown, status = 200, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...HEADERS, ...extra } });
const ERRORS = { 403: 'forbidden', 404: 'not_found', 410: 'gone' } as const;
const tooMany = () => json({ error: 'tooManyRequests' }, 429, { 'Retry-After': '60' });

/**
 * Owner of the verified key of the request (Fedify: signature, clock window, key ↔ actor). The request is rebuilt on the
 * public origin: the remote server signed the URL it asked for, not the internal one behind the reverse proxy.
 */
export const fedifySigner: SignerOf = async (req) => {
  const { getFederation } = await import('./index');
  const u = new URL(req.url);
  const pub = new Request(`${publicOrigin()}${u.pathname}${u.search}`, { method: req.method, headers: req.headers });
  const owner = await getFederation().createContext(pub, undefined).getSignedKeyOwner().catch(() => null);
  return owner?.id?.href ?? null;
};

export function exportHandlers(signer: SignerOf = fedifySigner, now: () => Date = () => new Date()) {
  /** Rate limit (per IP before the signature check, per export after), then the access rule. */
  async function access(req: Request, handle: string): Promise<{ ok: true; a: Extract<ExportAccess, { ok: true }> } | { ok: false; res: Response }> {
    if (!federationEnabled()) return { ok: false, res: json({ error: 'not_found' }, 404) };
    if (!rateLimit(`exportip:${clientIp(req)}`, EXPORT_RATE_PER_MIN, 60_000)) return { ok: false, res: tooMany() };
    const a = exportAccess(getDb().db, handle, await signer(req), now());
    if (!a.ok) return { ok: false, res: json({ error: ERRORS[a.status] }, a.status) };
    if (!rateLimit(`export:${a.userId}`, EXPORT_RATE_PER_MIN, 60_000)) return { ok: false, res: tooMany() };
    return { ok: true, a };
  }
  return {
    async manifest(req: Request, { params }: { params: Params }) {
      const p = await params;
      const r = await access(req, p.handle);
      return r.ok ? json(exportManifest(getDb().db, r.a, now())) : r.res;
    },
    async page(req: Request, { params }: { params: Params }) {
      const p = await params;
      if (!isExportCollection(p.collection)) return json({ error: 'not_found' }, 404);
      const r = await access(req, p.handle);
      if (!r.ok) return r.res;
      const after = new URL(req.url).searchParams.get('after') ?? '';
      const page = exportPage(getDb().db, r.a, p.collection, after.slice(0, 100), now());
      if (!page.next) markExportRead(getDb().db, r.a.userId, p.collection); // #1978: last page read by the main account
      return json(page);
    },
    async media(req: Request, { params }: { params: Params }) {
      const p = await params;
      if (p.collection !== 'media') return json({ error: 'not_found' }, 404);
      const r = await access(req, p.handle);
      if (!r.ok) return r.res;
      const f = exportMediaFile(getDb().db, r.a, p.id, now());
      if (!f) return json({ error: 'not_found' }, 404);
      const size = statSync(f.path).size;
      const range = parseRange(req.headers.get('range'), size);
      if (range === 'invalid') return new Response(null, { status: 416, headers: { ...HEADERS, 'Content-Range': `bytes */${size}` } });
      const { start, end } = range ?? { start: 0, end: size - 1 };
      return new Response(Readable.toWeb(fileRange(f.path, start, end)) as ReadableStream, {
        status: range ? 206 : 200,
        headers: {
          ...HEADERS, 'Content-Type': f.contentType, 'Content-Length': String(end - start + 1), 'Accept-Ranges': 'bytes',
          ...(range ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}),
        },
      });
    },
  };
}
