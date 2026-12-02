import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb, type Db } from '@/db';
import { user } from '@/db/schema';
import { blockDomain } from '@/lib/federation/moderation';
import { aliasUrls, confirmAlias, listAliases, removeAlias, startAlias, ALIAS_MAX, type AliasDeps } from '@/lib/federation/alias';
import type { MailMessage } from '@/lib/mail';

// Account merge, step 1 (#1965): alias declared with a fresh emailed code, published as alsoKnownAs.
let db: Db;
let mails: MailMessage[];
let deps: AliasDeps;
let clock: number;

beforeEach(() => {
  vi.stubEnv('FEDERATION', 'on');
  vi.stubEnv('PUBLIC_URL', 'https://new.example');
  vi.stubEnv('BETTER_AUTH_URL', 'https://new.example');
  db = openDb(':memory:').db;
  db.insert(user).values([{ id: 'u1', name: 'Alice', email: 'alice@x.test' }, { id: 'u2', name: 'Bob', email: 'bob@x.test' }]).run();
  mails = [];
  clock = Date.UTC(2026, 11, 1);
  deps = {
    resolve: async ({ handle, domain }) => (handle === 'zorro' ? null : { actorUrl: `https://${domain}/ap/users/${handle}`, handle, displayName: null, inboxUrl: `https://${domain}/ap/users/${handle}/inbox`, sharedInboxUrl: null }),
    mailer: async (m) => { mails.push(m); },
    now: () => new Date(clock),
  };
});
afterEach(() => vi.unstubAllEnvs());

const flush = () => new Promise((r) => setTimeout(r, 0));
const codeOf = async () => { await flush(); return /\b(\d{6})\b/.exec(mails.at(-1)!.text)![1]; };

describe('alias of the old account', () => {
  it('adds only with the emailed code, then publishes the actor URL', async () => {
    const r = await startAlias(db, 'u1', 'alice@old.example', deps);
    expect(r).toEqual({ ok: true, address: 'alice@old.example' });
    expect(listAliases(db, 'u1')).toEqual([]); // nothing before the code
    const code = await codeOf();
    expect(mails.at(-1)!.to).toBe('alice@x.test');
    expect(confirmAlias(db, 'u1', code === '000000' ? '000001' : '000000', new Date(clock)).ok).toBe(false);
    expect(confirmAlias(db, 'u1', code, new Date(clock))).toEqual({ ok: true, address: 'alice@old.example' });
    expect(aliasUrls(db, 'u1')).toEqual(['https://old.example/ap/users/alice']);
    expect(aliasUrls(db, 'u2')).toEqual([]);
  });

  it('accepts an actor profile URL', async () => {
    expect((await startAlias(db, 'u1', 'https://old.example/ap/users/alice', deps)).ok).toBe(true);
  });

  it('refuses after 3 wrong codes, an expired code, and a code of another account', async () => {
    await startAlias(db, 'u1', 'alice@old.example', deps);
    const code = await codeOf();
    const bad = code === '111111' ? '222222' : '111111';
    for (let i = 0; i < 3; i++) expect(confirmAlias(db, 'u1', bad, new Date(clock))).toEqual({ ok: false, error: 'aliasCodeInvalid' });
    expect(confirmAlias(db, 'u1', code, new Date(clock)).ok).toBe(false); // challenge burnt

    clock += 60_000;
    await startAlias(db, 'u1', 'alice@old.example', deps);
    const code2 = await codeOf();
    expect(confirmAlias(db, 'u2', code2, new Date(clock)).ok).toBe(false);
    expect(confirmAlias(db, 'u1', code2, new Date(clock + 11 * 60_000)).ok).toBe(false);
    expect(listAliases(db, 'u1')).toEqual([]);
  });

  it('translated errors: invalid address, own server, blocked server, private host, unknown account', async () => {
    expect(await startAlias(db, 'u1', 'not an address', deps)).toEqual({ ok: false, error: 'invalidAddress' });
    expect(await startAlias(db, 'u1', 'alice@new.example', deps)).toEqual({ ok: false, error: 'aliasOwnServer' });
    expect(await startAlias(db, 'u1', 'alice@192.168.1.5', deps)).toEqual({ ok: false, error: 'invalidAddress' });
    expect(await startAlias(db, 'u1', 'zorro@old.example', deps)).toEqual({ ok: false, error: 'addressNotFound' });
    blockDomain(db, 'bad.example');
    expect(await startAlias(db, 'u1', 'alice@bad.example', deps)).toEqual({ ok: false, error: 'blocked' });
    await flush();
    expect(mails).toHaveLength(0);
  });

  it('federation off: refused', async () => {
    vi.stubEnv('FEDERATION', 'off');
    expect(await startAlias(db, 'u1', 'alice@old.example', deps)).toEqual({ ok: false, error: 'federationOff' });
  });

  it('throttles resends, rejects duplicates and caps the number of aliases', async () => {
    await startAlias(db, 'u1', 'alice@old.example', deps);
    expect(await startAlias(db, 'u1', 'alice@old.example', deps)).toEqual({ ok: false, error: 'tooManyRequests' });
    clock += 31_000;
    confirmAlias(db, 'u1', await codeOf(), new Date(clock));
    clock += 31_000;
    expect(await startAlias(db, 'u1', 'alice@old.example', deps)).toEqual({ ok: false, error: 'aliasExists' });
    for (let i = 0; i < ALIAS_MAX - 1; i++) {
      clock += 31_000;
      await startAlias(db, 'u1', `a${i}@old.example`, deps);
      confirmAlias(db, 'u1', await codeOf(), new Date(clock));
    }
    clock += 31_000;
    expect(await startAlias(db, 'u1', 'extra@old.example', deps)).toEqual({ ok: false, error: 'aliasLimit' });
  });

  it('removal: only my own aliases', async () => {
    await startAlias(db, 'u1', 'alice@old.example', deps);
    confirmAlias(db, 'u1', await codeOf(), new Date(clock));
    const id = listAliases(db, 'u1')[0].id;
    expect(removeAlias(db, 'u2', id)).toBe(false);
    expect(removeAlias(db, 'u1', id)).toBe(true);
    expect(aliasUrls(db, 'u1')).toEqual([]);
  });
});
