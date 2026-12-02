/** Header set by `src/proxy.ts` on every non-read `/api` request, read by `assertUser` (#1968). Own module: the proxy must not import the database. */
export const WRITE_HEADER = 'x-st-write';
