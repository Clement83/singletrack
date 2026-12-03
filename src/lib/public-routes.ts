import { isFederationPath } from './federation/paths';

/**
 * Routes reachable without a session. Everything else is private (safe by default).
 * Public data routes go under /api/s/ and /api/t/ (offline cache, see AGENTS.md).
 * `/api/app` (#1720): companion app, no cookie; each route checks its own Bearer token (401), except `pair` and `i/<token>` (public by design).
 */
const PUBLIC_BASES = ['/login', '/s', '/t', '/i', '/api/auth', '/api/health', '/api/s', '/api/t', '/api/i', '/api/app', '/cal', '/offline', '/icons'];
// `/`: track map open to visitors without an account (#1591), who only see public data.
// `/rejoindre` (#1823): the page sends a visitor to `/login?next=…` itself, keeping the link (a private page would lose it).
const PUBLIC_EXACT = ['/', '/rejoindre', '/api/locale', '/api/federation/remote-join', '/api/login/code', '/api/login/verify', '/manifest.webmanifest', '/sw.js', '/icon.svg', '/favicon.ico', '/robots.txt'];

/**
 * **GET-only** reads open without a session for the map (#1589). Each route filters by visibility itself
 * (anonymous = `public` tracks and outings only). The rest of `/api/tracks/*` (segments, import, writes) stays private.
 */
const PUBLIC_READ_EXACT = ['/api/tracks', '/api/tracks/geometry', '/api/tracks/search', '/api/outings/map'];
const PRIVATE_TRACK_SUBROUTES = ['segments', 'import'];

export function isPublicRead(pathname: string, method: string): boolean {
  if (method !== 'GET' && method !== 'HEAD') return false;
  if (PUBLIC_READ_EXACT.includes(pathname)) return true;
  if (/^\/api\/outings\/map\/[^/]+$/.test(pathname)) return true; // GET /api/outings/map/<id>: frozen route (#1596)
  const m = /^\/api\/tracks\/([^/]+)$/.exec(pathname); // GET /api/tracks/<slug> (fiche)
  return !!m && !PRIVATE_TRACK_SUBROUTES.includes(m[1]);
}

export function isPublicPath(pathname: string): boolean {
  // Federation (#1474): /.well-known/webfinger|nodeinfo, /nodeinfo, /ap (no session, HTTP signatures instead).
  return isFederationPath(pathname) || PUBLIC_EXACT.includes(pathname) || PUBLIC_BASES.some((b) => pathname === b || pathname.startsWith(`${b}/`));
}
