import { describe, it, expect } from 'vitest';
import { openDb } from '@/db';
import { user } from '@/db/schema';
import { emailOfHandle, parseLoginIdentifier, safeLoginHint } from '@/lib/login-identifier';
import { joinUrlOn } from '@/lib/federation/claim-links';

const D = 'fed2.example';
describe('login identifier (#1991)', () => {
  it('parses emails and identifiers of this server', () => {
    expect(parseLoginIdentifier('Moi@Fed2.example', D)).toEqual({ kind: 'handle', handle: 'moi' });
    expect(parseLoginIdentifier('@moi@fed2.example', D)).toEqual({ kind: 'handle', handle: 'moi' });
    expect(parseLoginIdentifier('moi', D)).toEqual({ kind: 'handle', handle: 'moi' });
    expect(parseLoginIdentifier('@moi', D)).toEqual({ kind: 'handle', handle: 'moi' });
    expect(parseLoginIdentifier(' a@b.org ', D)).toEqual({ kind: 'email', email: 'a@b.org' });
    expect(parseLoginIdentifier('moi@fed2.example', 'other.example')).toEqual({ kind: 'email', email: 'moi@fed2.example' });
    expect(parseLoginIdentifier('', D)).toBeNull();
    expect(parseLoginIdentifier('a b', D)).toBeNull();
    expect(parseLoginIdentifier(3, D)).toBeNull();
  });
  it('login_hint: only an identifier of this server', () => {
    expect(safeLoginHint('moi@fed2.example', D)).toBe('moi@fed2.example');
    expect(safeLoginHint('moi@evil.example', D)).toBeUndefined();
    expect(safeLoginHint('moi', D)).toBeUndefined();
    expect(safeLoginHint('x@y', D)).toBeUndefined();
    expect(safeLoginHint(undefined, D)).toBeUndefined();
  });
  it('resolves the email server side only', () => {
    const { db } = openDb(':memory:');
    db.insert(user).values({ id: 'u1', name: 'Moi', email: 'moi@mail.org', handle: 'moi' } as never).run();
    expect(emailOfHandle(db, 'moi')).toBe('moi@mail.org');
    expect(emailOfHandle(db, 'nobody')).toBeNull();
  });
  it('join URL carries login_hint', () => {
    expect(joinUrlOn('fed2.example', 'https://a/ap/o/1', 'https://a/c', 'moi@fed2.example')).toContain('&login_hint=moi%40fed2.example');
    expect(joinUrlOn('fed2.example', 'https://a/ap/o/1', null)).not.toContain('login_hint');
  });
});
