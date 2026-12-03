import { eq } from 'drizzle-orm';
import type { Db } from '@/db';
import { user } from '@/db/schema';
import { HANDLE_RE } from '@/lib/federation/handle';

/**
 * What the login field accepts (#1991): an email, or a federated identifier of this server
 * (`pseudo`, `pseudo@this-server`, `@pseudo@this-server`). Identifiers are public, emails never leave the server.
 */
export type LoginIdentifier = { kind: 'email'; email: string } | { kind: 'handle'; handle: string } | null;

export function parseLoginIdentifier(raw: unknown, domain: string): LoginIdentifier {
  if (typeof raw !== 'string') return null;
  const s = raw.trim().toLowerCase();
  if (!s || s.length > 320) return null;
  const at = s.replace(/^@/, '');
  const handleOnly = /^@?[a-z0-9_]+$/.test(s) && !s.includes('.');
  if (handleOnly && HANDLE_RE.test(at)) return { kind: 'handle', handle: at };
  const m = /^@?([a-z0-9_]{3,30})@([^@\s]+)$/.exec(s);
  if (m && m[2] === domain.toLowerCase()) return { kind: 'handle', handle: m[1] };
  if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s)) return { kind: 'email', email: s };
  return null;
}

/** Email of the account behind a handle, or null if unknown. Server side only: never put it in a response. */
export function emailOfHandle(db: Db, handle: string): string | null {
  return db.select({ email: user.email }).from(user).where(eq(user.handle, handle)).get()?.email ?? null;
}

/** Value of the `login_hint` parameter kept on `/login` (#1991): `pseudo@this-server` only, else ignored. */
export function safeLoginHint(value: unknown, domain: string): string | undefined {
  if (typeof value !== 'string' || value.length > 100) return undefined;
  const p = parseLoginIdentifier(value, domain);
  return p?.kind === 'handle' && value.includes('@') ? `${p.handle}@${domain}` : undefined;
}
