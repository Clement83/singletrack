/** Map parameters that a return after sign-in may carry (#1591): view (#1577) and filters (`src/lib/tracks/filters.ts`). */
const MAP_PARAM = /^[a-zA-Z]{1,16}$/;

/**
 * Return after sign-in: the page of a guest link `/i/<token>` (#1434) or the map `/` with its view (#1591, `?t=&z=&lat=&lng=`),
 * never a free URL (no open redirect).
 */
export function safeNext(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 1000) return undefined;
  if (/^\/i\/[A-Za-z0-9_-]{20,100}$/.test(value)) return value;
  if (value.startsWith('/rejoindre?')) return safeJoinNext(value);
  if (value !== '/' && !value.startsWith('/?')) return undefined;
  const params = new URLSearchParams(value.slice(2));
  for (const k of params.keys()) if (!MAP_PARAM.test(k)) return undefined;
  const qs = params.toString();
  return qs ? `/?${qs}` : '/';
}

/** `/rejoindre?uri=<https…>&claim=<https…>[&answer=yes|maybe|no]` exactly (#1823), nothing else. */
function safeJoinNext(value: string): string | undefined {
  const params = new URLSearchParams(value.slice('/rejoindre?'.length));
  const keys = [...params.keys()];
  if (new Set(keys).size !== keys.length || keys.some((k) => k !== 'uri' && k !== 'claim' && k !== 'answer')) return undefined;
  const uri = params.get('uri'), claim = params.get('claim'), answer = params.get('answer');
  if (!uri || uri.length > 400 || (claim != null && (!claim || claim.length > 400))) return undefined; // no claim: public outing of the map (#1824)
  if (answer != null && answer !== 'yes' && answer !== 'maybe' && answer !== 'no') return undefined;
  try { if (new URL(uri).protocol !== 'https:' && new URL(uri).protocol !== 'http:') return undefined; if (claim && new URL(claim).protocol !== 'https:' && new URL(claim).protocol !== 'http:') return undefined; } catch { return undefined; }
  const out = new URLSearchParams({ uri });
  if (claim) out.set('claim', claim);
  if (answer) out.set('answer', answer);
  return `/rejoindre?${out.toString()}`;
}
