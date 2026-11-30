/** Splits a long opaque code (invitation token) into groups of 4 for reading; short codes and addresses stay whole. */
export function groupCode(code: string): string[] {
  if (!/^[A-Za-z0-9_-]{12,}$/.test(code)) return [code];
  return code.match(/.{1,4}/g) ?? [code];
}

/** Absolute http(s) or custom-scheme URL as is; a path is resolved against the given origin. */
export function resolveShareUrl(url: string, origin: string): string {
  return url.startsWith('/') ? `${origin}${url}` : url;
}

/** Web Share only makes sense for http(s) links (not `singletrack://`). */
export const isWebUrl = (url: string): boolean => /^https?:\/\//.test(url);
