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

/** Compact card (menu, #1993): the value shown is the code, or the link (also the one behind the QR). */
export type CompactView = 'code' | 'link' | 'qr';

/** Tapping a view opens it; tapping the open view again goes back to the code. */
export function nextCompactView(current: CompactView, tapped: 'link' | 'qr'): CompactView {
  return current === tapped ? 'code' : tapped;
}

/** What the compact card shows and copies. */
export function compactValue(view: CompactView, code: string, url: string): string {
  return view === 'code' ? code : url;
}
