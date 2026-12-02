import { NextRequest, NextResponse } from 'next/server';
import { getSessionCookie } from 'better-auth/cookies';
import { isPublicPath, isPublicRead } from '@/lib/public-routes';
import { isFederationPath } from '@/lib/federation/paths';
import { federationEnabled, publicOrigin } from '@/lib/federation/config';
import { WRITE_HEADER } from '@/lib/current-user-const';

// Optimistic filter (cookie presence): the real session check is redone on the server
// in every private layout/page (requireUser) and every write action (assertUser).
export async function proxy(req: NextRequest) {
  const { pathname } = req.nextUrl;
  // Writes (#1968): flagged for `assertUser`, which refuses them to a moved account. A client-sent value is overwritten.
  const headers = new Headers(req.headers);
  if (pathname.startsWith('/api/') && !['GET', 'HEAD', 'OPTIONS'].includes(req.method)) headers.set(WRITE_HEADER, '1'); else headers.delete(WRITE_HEADER);
  const pass = () => NextResponse.next({ request: { headers } });
  // Federation (#1474): BEFORE the redirect to /login. `FEDERATION=off`: 404, nothing reaches Fedify.
  if (isFederationPath(pathname)) {
    if (!federationEnabled()) return new NextResponse(null, { status: 404 });
    // Export of a moved account (#1971): Next route handlers, which verify the HTTP signature themselves (never Fedify's router).
    if (pathname.startsWith('/ap/export/')) return pass();
    return await handleFederation(req);
  }
  if (isPublicPath(pathname) || isPublicRead(pathname, req.method) || getSessionCookie(req)) return pass();
  if (pathname.startsWith('/api/')) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  return NextResponse.redirect(new URL('/login', req.url));
}

// Fedify (@fedify/next) answers WebFinger, NodeInfo, actor and inboxes; the rest passes through (Next 404 page).
async function handleFederation(req: NextRequest) {
  const [{ fedifyWith }, { getFederation }, guard] = await Promise.all([import('@fedify/next'), import('@/lib/federation'), import('@/lib/federation/inbox-guard')]);
  // `/nodeinfo/2.1` is read with `Accept: application/json` (Fedify's own `getNodeInfo`, Mastodon…), which `fedifyWith` only
  // routes for `/.well-known/nodeinfo`: hand it to Fedify directly, otherwise the document is a Next 404 (#1775).
  if (req.nextUrl.pathname.startsWith('/nodeinfo/')) return getFederation().fetch(req, { contextData: undefined });
  // Deleted account (#1967): its actor URL answers 410 with a Tombstone (never 404, never the old document).
  const gone = await goneActor(req);
  if (gone) return gone;
  const next = fedifyWith(getFederation())();
  if (!guard.isInboxRequest(req, req.nextUrl.pathname)) return (await next(req)) as Response;
  // Inboxes (#1477): size, blocked server, rate, before signature verification.
  const g = await guard.guardInbox(req);
  if ('response' in g) return g.response;
  const res = (await next(new NextRequest(g.request))) as Response;
  guard.logFedifyRefusal(g.domain, res.status);
  return res;
}

async function goneActor(req: NextRequest): Promise<Response | null> {
  const m = /^\/ap\/users\/([a-z0-9_]{1,64})$/.exec(req.nextUrl.pathname);
  if (!m || req.method !== 'GET') return null;
  const [{ getDb }, { isDeletedHandle }] = await Promise.all([import('@/db'), import('@/lib/federation/handle')]);
  if (!isDeletedHandle(getDb().db, m[1])) return null;
  const id = `${publicOrigin()}${req.nextUrl.pathname}`;
  return new Response(JSON.stringify({ '@context': 'https://www.w3.org/ns/activitystreams', id, type: 'Tombstone', formerType: 'Person' }), {
    status: 410, headers: { 'content-type': 'application/activity+json; charset=utf-8', 'cache-control': 'public, max-age=300' },
  });
}

export const config = { matcher: ['/((?!_next/static|_next/image).*)'] };
