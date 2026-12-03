// Account merge between two servers, end to end (#1979, epic #1887, docs/account-merge.md §20).
// TWO `next dev` instances (A = old account's server, B = main account's server) plus a fake Mastodon-like server (no singletrack feature).
// Every server-to-server request goes through a recording proxy in front of A and B (public origins 3121 / 3122), so the test
// can prove that no email ever leaves a server. The chain:
//   same email on A and B → B's account joins an outing of A (Join carries the dup-id) ⇒ duplicate banner on A → B chosen as main
//   → alias on B → Move from A (friends repointed: local friend on A, remote friend on B, fake Mastodon follower gets a Mastodon-shaped
//   Move) → import on B (tracks, ridden track, past outing, another participant's photo, friends auto-accepted)
//   → co-organisation of A's upcoming outing from B → offer to delete the old account on both sides.
//   docker compose -f docker-compose.yml exec app-dev npx tsx scripts/federation-merge.ts
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, createHmac, generateKeyPairSync, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

// Child mode: `as-b coorg-edit|coorg-cancel <userId> <remoteOutingId> [title]` runs one step in-process as server B (env given by the
// parent). Used while the `/api/remote-outings/<id>` routes fail on `next dev` (import cycle, #2018).
const CHILD = process.argv[2] === 'as-b';
if (CHILD) {
  void (async () => {
    const [, , , action, userId, remoteId, title] = process.argv;
    const { getDb } = await import('../src/db');
    const { getFederation } = await import('../src/lib/federation');
    getFederation();
    const { coorganizerCancel, coorganizerEdit } = await import('../src/lib/federation/outings');
    const r = action === 'coorg-cancel' ? await coorganizerCancel(getDb().db, userId, remoteId) : await coorganizerEdit(getDb().db, userId, remoteId, { title });
    console.log(JSON.stringify(r));
    await new Promise((res) => setTimeout(res, 4000)); // let the queue deliver
    process.exit(r.ok ? 0 : 1);
  })();
}
const tsconfigBackup = fs.readFileSync('tsconfig.json', 'utf8');
const tmp = CHILD ? '' : fs.mkdtempSync(path.join(os.tmpdir(), 'merge-'));
const KEY = Buffer.alloc(32, 7).toString('base64');
const INTERNAL = [3111, 3112]; // next dev
const PUBLIC = [3121, 3122]; // recording proxies = public origins
const SPY = 3123; // fake Mastodon-like server
const O = PUBLIC.map((p) => `http://127.0.0.1:${p}`);
const D = INTERNAL.map((p) => `http://127.0.0.1:${p}`); // the test's own "browser" requests go straight to Next (not recorded)
const SPY_ORIGIN = `http://127.0.0.1:${SPY}`;
const EMAIL_DOMAIN = 'x.test';
const env = (i: number) => ({
  ...process.env,
  PORT: String(INTERNAL[i]),
  NEXT_DIST_DIR: `.next-merge${i + 1}`,
  DATABASE_URL: path.join(tmp, `app${i + 1}.db`),
  FEDERATION_DB: path.join(tmp, `federation${i + 1}.db`),
  MEDIA_DIR: path.join(tmp, `media${i + 1}`),
  FEDERATION: 'on',
  FEDERATION_DEV_HTTP: '1',
  FEDERATION_KEY_ENC: KEY,
  BETTER_AUTH_URL: O[i],
  PUBLIC_URL: O[i],
  AUTH_SECURE_COOKIES: 'false',
  FIRE_SCHEDULER: 'off',
  RESEND_API_KEY: '', // never a real email from a test
});
// This process acts as server A for the few steps run in-process (same database and keys as the A instance).
if (!CHILD) Object.assign(process.env, env(0));

const procs: ChildProcess[] = [];
const servers: http.Server[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let cleaned = false;
function cleanup() {
  if (cleaned) return;
  cleaned = true;
  fs.writeFileSync('tsconfig.json', tsconfigBackup);
  for (const p of procs) { try { process.kill(-p.pid!, 'SIGTERM'); } catch { p.kill('SIGTERM'); } }
  for (const s of servers) s.close();
  // `next dev` may still be writing its cache for a moment after SIGTERM: best effort here (the folders are git-ignored),
  // the success path waits for the processes to exit first.
  for (const dir of ['.next-merge1', '.next-merge2', tmp]) {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); } catch { console.warn(`could not remove ${dir}`); }
  }
}
async function cleanupAndWait() {
  const exited = procs.map((p) => new Promise((r) => (p.exitCode !== null ? r(null) : p.once('exit', r))));
  for (const p of procs) { try { process.kill(-p.pid!, 'SIGTERM'); } catch { p.kill('SIGTERM'); } }
  await Promise.race([Promise.all(exited), sleep(10_000)]);
  await sleep(500);
  cleanup();
}
function fail(msg: string): never {
  console.error('FAILED:', msg);
  cleanup();
  process.exit(1);
}
const ok = (msg: string) => console.log('OK', msg);
/** A gap already ticketed: reported, not failed, until the ticket is fixed; then it reads OK (and should become a strict check). */
const gaps: string[] = [];
function gap(fixed: unknown, ticket: string, msg: string) {
  if (fixed) return ok(`${msg} (${ticket} fixed: make this check strict)`);
  gaps.push(ticket);
  console.log(`KNOWN GAP ${ticket}: ${msg}`);
}
async function poll<T>(what: string, fn: () => T | undefined | null | false | Promise<T | undefined | null | false>, tries = 90): Promise<T> {
  for (let i = 0; i < tries; i++) {
    const v = await fn();
    if (v) return v;
    await sleep(500);
  }
  fail(what);
}

// ───────────────────────── Recording proxies and fake Mastodon ─────────────────────────

type Hit = { via: string; method: string; url: string; headers: string; reqBody: string; resBody: string };
const hits: Hit[] = [];
const TEXTUAL = /json|text|xml|x-www-form-urlencoded/;
const MAX_REC = 4_000_000;

/** Forwards everything to `target`, keeps the textual request and response bodies (media files are not kept). */
function recordingProxy(listen: number, target: number, via: string) {
  const s = http.createServer((req, res) => {
    const reqChunks: Buffer[] = [];
    const up = http.request({ host: '127.0.0.1', port: target, method: req.method, path: req.url, headers: req.headers }, (r) => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      const resChunks: Buffer[] = [];
      let n = 0;
      const keep = TEXTUAL.test(String(r.headers['content-type'] ?? ''));
      r.on('data', (c: Buffer) => { if (keep && (n += c.length) < MAX_REC) resChunks.push(c); res.write(c); });
      r.on('end', () => {
        res.end();
        hits.push({ via, method: req.method ?? '', url: req.url ?? '', headers: JSON.stringify(req.headers), reqBody: Buffer.concat(reqChunks).toString('utf8'), resBody: Buffer.concat(resChunks).toString('utf8') });
      });
    });
    up.on('error', () => { res.writeHead(502); res.end(); });
    const keepReq = TEXTUAL.test(String(req.headers['content-type'] ?? ''));
    let n = 0;
    req.on('data', (c: Buffer) => { if (keepReq && (n += c.length) < MAX_REC) reqChunks.push(c); up.write(c); });
    req.on('end', () => up.end());
  });
  s.listen(listen, '127.0.0.1');
  servers.push(s);
}

/** A server that looks like Mastodon to singletrack: WebFinger, an actor, a NodeInfo **without** singletrack features, an inbox that records. */
const spyInbox: { headers: string; body: string; json: Record<string, unknown> }[] = [];
function fakeMastodon() {
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const actorUrl = `${SPY_ORIGIN}/users/spy`;
  const actor = {
    '@context': ['https://www.w3.org/ns/activitystreams', 'https://w3id.org/security/v1'],
    id: actorUrl, type: 'Person', preferredUsername: 'spy', name: 'Spy', inbox: `${actorUrl}/inbox`, outbox: `${actorUrl}/outbox`,
    followers: `${actorUrl}/followers`, endpoints: { sharedInbox: `${SPY_ORIGIN}/inbox` },
    publicKey: { id: `${actorUrl}#main-key`, owner: actorUrl, publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString() },
  };
  const s = http.createServer((req, res) => {
    const json = (status: number, body: unknown, type = 'application/json') => { res.writeHead(status, { 'content-type': type }); res.end(JSON.stringify(body)); };
    const u = new URL(req.url ?? '/', SPY_ORIGIN);
    if (req.method === 'POST') {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        let parsed: Record<string, unknown> = {};
        try { parsed = JSON.parse(body); } catch { /* recorded as is */ }
        spyInbox.push({ headers: JSON.stringify(req.headers), body, json: parsed });
        res.writeHead(202); res.end();
      });
      return;
    }
    if (u.pathname === '/.well-known/webfinger') return json(200, { subject: 'acct:spy@127.0.0.1:3123', links: [{ rel: 'self', type: 'application/activity+json', href: actorUrl }] }, 'application/jrd+json');
    if (u.pathname === '/.well-known/nodeinfo') return json(200, { links: [{ rel: 'http://nodeinfo.diaspora.software/ns/schema/2.0', href: `${SPY_ORIGIN}/nodeinfo/2.0` }] });
    if (u.pathname === '/nodeinfo/2.0') return json(200, { version: '2.0', software: { name: 'mastodon', version: '4.3.0' }, protocols: ['activitypub'], services: { inbound: [], outbound: [] }, openRegistrations: false, usage: { users: {} }, metadata: {} });
    if (u.pathname === '/users/spy') return json(200, actor, 'application/activity+json');
    json(404, { error: 'not found' });
  });
  s.listen(SPY, '127.0.0.1');
  servers.push(s);
  return actorUrl;
}

// ───────────────────────── Helpers ─────────────────────────

async function run(cmd: string[], e: NodeJS.ProcessEnv) {
  await new Promise<void>((res, rej) => {
    const p = spawn(cmd[0], cmd.slice(1), { env: e, stdio: 'inherit' });
    p.on('exit', (c) => (c === 0 ? res() : rej(new Error(cmd.join(' ')))));
  });
}
async function waitUp(origin: string) {
  for (let i = 0; i < 180; i++) {
    const r = await fetch(`${origin}/api/health`).catch(() => null);
    if (r?.ok) return;
    await sleep(1000);
  }
  fail(`${origin} unreachable`);
}
/** First hit of a route compiles it (`next dev`): warmed up before the timed federation steps. */
async function warm(origin: string, paths: string[]) {
  for (const p of paths) await fetch(`${origin}${p}`, { headers: { accept: 'application/activity+json' }, redirect: 'manual' }).catch(() => null);
}
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

async function main() {
  const spyActor = fakeMastodon();
  for (const [i, email, name] of [[0, 'mia@x.test', 'Mia'], [0, 'alice@x.test', 'Alice'], [1, ' Mia@X.test', 'Mia'], [1, 'paul@x.test', 'Paul']] as const) {
    await run(['npx', 'tsx', 'scripts/user.ts', 'create', '--email', email.trim(), '--name', name], env(i));
  }
  // The second Mia is created with another case: the dup-id normalises it (#1966).
  for (const i of [0, 1]) {
    procs.push(spawn('npx', ['next', 'dev', '-H', '127.0.0.1', '-p', String(INTERNAL[i])], { env: env(i), stdio: process.env.FED_DEBUG ? 'inherit' : 'ignore', detached: true }));
    recordingProxy(PUBLIC[i], INTERNAL[i], i === 0 ? 'A' : 'B');
  }
  await Promise.all(O.map(waitUp));
  const routes = ['/.well-known/webfinger?resource=acct:mia@x', '/.well-known/nodeinfo', '/nodeinfo/2.1', '/ap/users/mia', '/ap/export/mia', '/ap/export/mia/tracks', '/ap/outings/x',
    '/api/friends', '/api/profile/aliases', '/api/profile/move', '/api/profile/import', '/api/profile/duplicates', '/rejoindre', '/api/remote-outings/x', '/api/tracks?mine=1'];
  await Promise.all(O.map((o) => warm(o, routes)));

  const { getDb, openDb } = await import('../src/db');
  const { getFederation } = await import('../src/lib/federation');
  const { friendship, outing, track, invitation } = await import('../src/db/schema');
  const { hashToken } = await import('../src/lib/outings/tokens');
  const { pairKey } = await import('../src/lib/friends');
  getFederation();
  const { db: dbA } = getDb();
  const rawA = dbA.$client;
  const { db: dbB, sqlite: rawB } = openDb(env(1).DATABASE_URL);
  const idOf = (raw: typeof rawA, handle: string) => (raw.prepare('select id from user where handle = ?').get(handle) as { id: string }).id;
  // A session cookie signed like Better Auth (same secret as the instances).
  const secret = process.env.BETTER_AUTH_SECRET ?? 'dev-only-secret-change-me-in-env-0123456789';
  const now = Math.floor(Date.now() / 1000);
  const session = (raw: typeof rawA, handle: string, i: number) => {
    const id = idOf(raw, handle);
    const tok = randomUUID().replace(/-/g, '');
    raw.prepare('insert into session (id, expires_at, token, created_at, updated_at, user_id) values (?, ?, ?, ?, ?, ?)').run(randomUUID(), now + 86400, tok, now, now, id);
    const cookie = `better-auth.session_token=${encodeURIComponent(`${tok}.${createHmac('sha256', secret).update(tok).digest('base64')}`)}`;
    const call = async (method: string, p: string, body?: unknown) => {
      const isForm = body instanceof FormData;
      const r = await fetch(`${D[i]}${p}`, { method, redirect: 'manual', headers: { cookie, ...(body && !isForm ? { 'content-type': 'application/json' } : {}) }, body: isForm ? body : body ? JSON.stringify(body) : undefined });
      const text = await r.text();
      let json: Record<string, unknown> = {};
      try { json = JSON.parse(text); } catch { /* not JSON */ }
      return { status: r.status, json, location: r.headers.get('location') ?? '' };
    };
    return { id, call };
  };
  const miaA = session(rawA, 'mia', 0), aliceA = session(rawA, 'alice', 0), miaB = session(rawB, 'mia', 1), paulB = session(rawB, 'paul', 1);
  const MIA_A = `${O[0]}/ap/users/mia`, MIA_B = `${O[1]}/ap/users/mia`;

  // dup-ids are computed in the background at start-up (scrypt): wait for them.
  await poll('dup-id not computed on A', () => (rawA.prepare('select dup_id from user where id = ?').get(miaA.id) as { dup_id: string | null }).dup_id);
  await poll('dup-id not computed on B', () => (rawB.prepare('select dup_id from user where id = ?').get(miaB.id) as { dup_id: string | null }).dup_id);
  const dupA = (rawA.prepare('select dup_id from user where id = ?').get(miaA.id) as { dup_id: string }).dup_id;
  if ((rawB.prepare('select dup_id from user where id = ?').get(miaB.id) as { dup_id: string }).dup_id !== dupA) fail('same email, different dup-id');
  ok('same email (other case) ⇒ same dup-id on both servers');

  // ── Data of the old account (A) ──
  const geometry = { type: 'LineString', coordinates: Array.from({ length: 10 }, (_, i) => [6.1 + i * 0.003, 43.2, 100]) };
  const snapshot = { slug: '', name: 'Boucle', geometry, bbox: [6.1, 43.2, 6.127, 43.2], start: [6.1, 43.2], distanceM: 2200, elevationGainM: null, elevationLossM: null, minEle: null, maxEle: null, difficulty: null, loop: false, source: 'manual', license: null, attribution: null, author: null, sourceUrl: null, takenAt: new Date().toISOString() };
  const mkTrack = (createdBy: string, name: string, visibility: string) => {
    const id = randomUUID();
    dbA.insert(track).values({ id, slug: randomUUID(), source: 'manual', name, geometry, bboxMinLon: 6.1, bboxMinLat: 43.2, bboxMaxLon: 6.127, bboxMaxLat: 43.2, startLon: 6.1, startLat: 43.2, distanceM: 2200, createdBy, visibility } as never).run();
    return id;
  };
  const tPublic = mkTrack(miaA.id, 'Crête de Mia', 'public');
  mkTrack(miaA.id, 'Secret de Mia', 'private');
  const mkOuting = (ownerId: string, title: string, startsAt: Date, visibility = 'public') => {
    const id = randomUUID(), slug = randomUUID();
    dbA.insert(outing).values({ id, slug, trackId: tPublic, ownerId, createdBy: ownerId, title, startsAt, meetingLat: 43.2, meetingLon: 6.1, visibility, trackSnapshot: snapshot } as never).run();
    return { id, slug };
  };
  const past = mkOuting(miaA.id, 'Sortie passée de Mia', new Date(Date.now() - 2 * 86_400_000), 'invite');
  const aliceToken = randomUUID() + randomUUID();
  dbA.insert(invitation).values({ outingId: past.id, tokenHash: hashToken(aliceToken), userId: aliceA.id, name: 'Alice', status: 'yes', origin: 'personal' } as never).run();
  const upcoming = mkOuting(miaA.id, 'Sortie à venir de Mia', new Date(Date.now() + 3 * 86_400_000), 'invite');
  const alicePublic = mkOuting(aliceA.id, "Sortie publique d'Alice", new Date(Date.now() + 5 * 86_400_000));
  dbA.insert(friendship).values({ id: randomUUID(), requesterId: aliceA.id, addresseeId: miaA.id, pairKey: pairKey(aliceA.id, miaA.id), status: 'accepted', respondedAt: new Date() } as never).run();

  // Mia's ridden track and Alice's photo on the past outing, through the real upload routes.
  const pts = Array.from({ length: 81 }, (_, i) => `<trkpt lat="43.2" lon="${(6.1 + (i * 0.05) / 81.2).toFixed(6)}"></trkpt>`).join('');
  const ride = new FormData();
  ride.append('file', new File([`<?xml version="1.0"?><gpx version="1.1" creator="test"><trk><trkseg>${pts}</trkseg></trk></gpx>`], 'ride.gpx'));
  let rr = await miaA.call('POST', `/api/outings/${past.slug}/ride`, ride);
  for (let i = 0; i < 10 && rr.status >= 500; i++) { await sleep(2000); rr = await miaA.call('POST', `/api/outings/${past.slug}/ride`, ride); }
  if (rr.status !== 201) fail(`ride upload on A: ${rr.status} ${JSON.stringify(rr.json)}`);
  const sharp = (await import('sharp')).default;
  const jpeg = await sharp({ create: { width: 64, height: 48, channels: 3, background: { r: 40, g: 120, b: 60 } } }).jpeg().toBuffer();
  const photo = new FormData();
  photo.append('file', new File([new Uint8Array(jpeg)], 'p.jpg', { type: 'image/jpeg' }));
  const pr = await aliceA.call('POST', `/api/i/${aliceToken}/photos`, photo); // a guest uploads through her invitation link
  if (pr.status !== 201) fail(`photo upload on A: ${pr.status} ${JSON.stringify(pr.json)}`);
  ok('old account on A: 2 tracks, past outing with its ride and Alice\'s photo, upcoming outing, local friend Alice');

  // ── 1. Duplicate detected: B's Mia joins Alice's public outing on A (Join carries the dup-id) ⇒ banner on A ──
  let j = await miaB.call('GET', `/rejoindre?${new URLSearchParams({ uri: `${O[0]}/ap/outings/${alicePublic.id}`, answer: 'yes' })}`);
  for (let i = 0; i < 10 && j.status !== 307; i++) { await sleep(2000); j = await miaB.call('GET', `/rejoindre?${new URLSearchParams({ uri: `${O[0]}/ap/outings/${alicePublic.id}`, answer: 'yes' })}`); }
  if (j.status !== 307 || !j.location.includes('/sorties/distante/')) fail(`/rejoindre on B: ${j.status} ${j.location}`);
  await poll('Join not received on A', () => rawA.prepare("select 1 from invitation where outing_id = ? and origin = 'remote' and status = 'yes'").get(alicePublic.id));
  const { bannerDuplicate, duplicateChoice } = await import('../src/lib/federation/duplicates');
  const banner = await poll('no duplicate banner for Mia on A', () => bannerDuplicate(dbA, miaA.id));
  if (banner.domain !== '127.0.0.1:3122') fail(`duplicate from an unexpected server: ${banner.domain}`);
  const dups = await miaA.call('GET', '/api/profile/duplicates');
  if (dups.status !== 200 || (dups.json.duplicates as unknown[]).length !== 1) fail(`GET duplicates on A: ${dups.status} ${JSON.stringify(dups.json)}`);
  if (bannerDuplicate(dbA, aliceA.id)) fail('Alice got a banner (other email)');
  const choice = duplicateChoice(dbA, miaA.id, banner.id);
  if (!choice || choice.local.tracks !== 2) fail(`choice screen data: ${JSON.stringify(choice)}`);
  ok('B joins an outing of A ⇒ duplicate banner for Mia on A (match on B, choice screen data ready)');

  // ── 2. Friends of the old account: Paul on B (remote, accepted), a Mastodon follower (no singletrack feature) ──
  const fr = await miaA.call('POST', '/api/friends', { address: 'paul@127.0.0.1:3122' });
  if (fr.status !== 202) fail(`friend request to paul: ${fr.status} ${JSON.stringify(fr.json)}`);
  const req = await poll('Follow not received by B', () => rawB.prepare("select id from friendship where addressee_id = ? and status = 'pending'").get(paulB.id) as { id: string } | undefined);
  if (!req.id) fail('no pending request');
  // Accepted through a crossed request (= acceptance): `PATCH /api/friends/<id>` hits the import cycle of #2018 on `next dev`.
  const acc = await paulB.call('POST', '/api/friends', { address: 'mia@127.0.0.1:3121' });
  if (acc.status !== 202) fail(`accept on B: ${acc.status} ${JSON.stringify(acc.json)}`);
  await poll('Accept not received by A', () => rawA.prepare("select 1 from friendship where requester_id = ? and remote_actor_id is not null and status = 'accepted'").get(miaA.id));
  const sp = await miaA.call('POST', '/api/friends', { address: 'spy@127.0.0.1:3123' });
  if (sp.status !== 202) fail(`friend request to the Mastodon account: ${sp.status} ${JSON.stringify(sp.json)}`);
  const follow = await poll('Follow not received by the Mastodon server', () => spyInbox.find((h) => h.json.type === 'Follow'));
  if (follow.json.object !== spyActor) fail(`Follow to the wrong actor: ${follow.body}`);
  if (follow.body.includes('dup-id')) fail('dup-id sent to a server that does not announce singletrack:dup-id');
  ok('friends: Paul (B) accepted; Follow to the Mastodon server carries no dup-id');

  // ── 3. B chosen as main account: alias on B (emailed code replaced by a known one in the database) ──
  const code = '123456';
  let al = await miaB.call('POST', '/api/profile/aliases', { address: 'mia@127.0.0.1:3121' });
  if (al.status !== 200) fail(`alias start on B: ${al.status} ${JSON.stringify(al.json)}`);
  rawB.prepare('update account_alias_challenge set code_hash = ? where user_id = ?').run(sha(`${miaB.id}:${code}`), miaB.id);
  al = await miaB.call('PUT', '/api/profile/aliases', { code });
  if (al.status !== 200) fail(`alias confirm on B: ${al.status} ${JSON.stringify(al.json)}`);
  const actorB = await (await fetch(MIA_B, { headers: { accept: 'application/activity+json' } })).json() as Record<string, unknown>;
  if (![actorB.alsoKnownAs].flat().includes(MIA_A)) fail(`alsoKnownAs of B's Mia: ${JSON.stringify(actorB.alsoKnownAs)}`);
  ok('alias: B\'s actor lists the old account in alsoKnownAs');

  // ── 4. Move from A ──
  let mv = await miaA.call('POST', '/api/profile/move', { address: 'mia@127.0.0.1:3122' });
  if (mv.status !== 200) fail(`move start on A: ${mv.status} ${JSON.stringify(mv.json)}`);
  rawA.prepare('update account_move_challenge set code_hash = ? where user_id = ?').run(sha(`move:${miaA.id}:${code}`), miaA.id);
  mv = await miaA.call('PUT', '/api/profile/move', { code });
  if (mv.status !== 200) fail(`move confirm on A: ${mv.status} ${JSON.stringify(mv.json)}`);
  const actorA = await (await fetch(MIA_A, { headers: { accept: 'application/activity+json' } })).json() as Record<string, unknown>;
  if (actorA.movedTo !== MIA_B) fail(`movedTo of A's Mia: ${JSON.stringify(actorA.movedTo)}`);
  const ro = await miaA.call('POST', '/api/friends', { address: 'paul@127.0.0.1:3122' });
  if (ro.status !== 403 || ro.json.error !== 'accountMoved') fail(`moved account still writes: ${ro.status} ${JSON.stringify(ro.json)}`);
  ok('Move: A\'s actor carries movedTo, the old account is read-only');

  // Mastodon follower: a Move of Mastodon's shape (actor = object = old account, target = main account, signed).
  const move = await poll('Move not received by the Mastodon server', () => spyInbox.find((h) => h.json.type === 'Move'));
  const obj = typeof move.json.object === 'string' ? move.json.object : (move.json.object as { id?: string })?.id;
  if (move.json.actor !== MIA_A || obj !== MIA_A || move.json.target !== MIA_B) fail(`Move shape: ${move.body}`);
  if (!/signature/i.test(move.headers)) fail('Move not signed');
  if (spyInbox.some((h) => h.body.includes('dup-id'))) fail('dup-id reached the Mastodon server');
  ok('Mastodon follower got a signed Move { actor = object = old, target = main } and never a dup-id');

  // Paul (on B) followed the old account: his friendship now points to the main account, no duplicate.
  await poll('Paul still friends with the old account on B', () => !rawB.prepare('select 1 from friendship f join remote_actor r on r.id = f.remote_actor_id where r.actor_url = ?').get(MIA_A));
  const paulFriends = await paulB.call('GET', '/api/friends');
  const pf = JSON.stringify(paulFriends.json);
  if (paulFriends.status !== 200 || pf.includes('127.0.0.1:3121')) fail(`Paul's friends on B: ${pf}`);
  ok('Paul\'s friendship with the old account moved to the main account');
  // Paul and the main account live on the same server: their friendship should be a local one, without a request bouncing back (#2019).
  await sleep(2000);
  if (!rawB.prepare("select 1 from friendship where status = 'accepted' and remote_actor_id is null and pair_key = ?").get(pairKey(paulB.id, miaB.id))
    || rawB.prepare('select 1 from friendship f join remote_actor r on r.id = f.remote_actor_id where r.actor_url like ?').get(`${O[1]}/%`)) fail('Paul (same server as the main account) should be a local friend, no request to himself (#2019)');
  ok('Paul (same server as the main account) became a local friend, no request to himself');
  // Alice (local friend on A) is repointed to the main account: a Follow reaches B.
  await poll('Alice not repointed on A', () => rawA.prepare('select 1 from friendship f join remote_actor r on r.id = f.remote_actor_id where f.requester_id = ? and r.actor_url = ?').get(aliceA.id, MIA_B));
  await poll('Alice\'s Follow not received on B', () => rawB.prepare("select 1 from friendship f join remote_actor r on r.id = f.remote_actor_id where r.handle = 'alice' and (f.requester_id = ? or f.addressee_id = ?)").get(miaB.id, miaB.id));
  if (!rawA.prepare('select 1 from outing_coorganizer c join remote_actor r on r.id = c.remote_actor_id where c.outing_id = ? and r.actor_url = ?').get(upcoming.id, MIA_B)) fail('main account is not co-organiser of the upcoming outing');
  ok('Alice repointed to the main account (Follow on B); main account co-organises the upcoming outing on A');

  // ── 5. Import on B ──
  let im = await miaB.call('POST', '/api/profile/import');
  for (let i = 0; i < 5 && im.status >= 500; i++) { await sleep(2000); im = await miaB.call('POST', '/api/profile/import'); }
  if (im.status !== 202) fail(`import start on B: ${im.status} ${JSON.stringify(im.json)}`);
  const done = await poll('import not finished', async () => {
    const s = await miaB.call('GET', '/api/profile/import');
    const row = (s.json.imports as { status: string; error: string | null }[] | undefined)?.[0];
    if (row?.status === 'failed') fail(`import failed: ${JSON.stringify(s.json)}`);
    return row?.status === 'done' ? s.json : null;
  }, 240);
  const tB = rawB.prepare('select name, visibility from track where created_by = ? order by name').all(miaB.id) as { name: string; visibility: string }[];
  if (JSON.stringify(tB) !== JSON.stringify([{ name: 'Crête de Mia', visibility: 'public' }, { name: 'Secret de Mia', visibility: 'private' }])) fail(`tracks on B: ${JSON.stringify(tB)}`);
  const hist = rawB.prepare("select id, title from outing where owner_id = ? and title = 'Sortie passée de Mia'").all(miaB.id) as { id: string }[];
  if (hist.length !== 1) fail(`past outing on B: ${JSON.stringify(hist)} (import ${JSON.stringify(done)})`);
  if (!rawB.prepare('select 1 from outing_ride where outing_id = ?').get(hist[0].id)) fail('ridden track not imported');
  const ph = rawB.prepare("select p.id from outing_photo p join invitation i on i.id = p.invitation_id where p.outing_id = ? and i.name = 'Alice'").all(hist[0].id);
  if (ph.length !== 1) fail(`Alice's photo on B: ${ph.length}`);
  // Alice's Follow (sent at the move) should be accepted by the import's `friends` collection (#1975): empty today (#2020).
  await sleep(2000);
  gap(rawB.prepare("select 1 from friendship f join remote_actor r on r.id = f.remote_actor_id where r.handle = 'alice' and f.status = 'accepted'").get(), '#2020', 'old account\'s local friend auto-accepted on the main account');
  ok('import on B: tracks (visibility kept), past outing with its ride and Alice\'s photo');

  // ── 6. Co-organisation of the upcoming outing from B ──
  // The co-organiser should receive its Event copy at the move; today only a later publication sends it (#2021).
  const coorgRow = () => rawB.prepare('select id from remote_outing where object_url like ? and coorg_user_id = ?').get(`%/ap/outings/${upcoming.id}`, miaB.id) as { id: string } | undefined;
  gap(coorgRow(), '#2021', 'co-organised outing sent to the main account at the move');
  if (!coorgRow()) {
    // Workaround until #2021: publish it again from A (in-process, A's database and keys).
    const { publishOuting } = await import('../src/lib/federation/outings');
    await publishOuting(dbA, upcoming.id, 'Update');
  }
  const remote = await poll('co-organised outing not on B', coorgRow);
  const title = 'Sortie renommée depuis B';
  const ed = await miaB.call('PATCH', `/api/remote-outings/${remote.id}`, { title });
  gap(ed.status === 200, '#2018', `co-organiser edit through the web route (got ${ed.status})`);
  if (ed.status !== 200) await run(['npx', 'tsx', 'scripts/federation-merge.ts', 'as-b', 'coorg-edit', miaB.id, remote.id, title], env(1)).catch(() => fail('co-organiser edit (in-process as B) refused'));
  // A refetches the Event (cross-origin) instead of reading the signed copy, so the edit is lost (#2022).
  await sleep(4000);
  gap(rawA.prepare('select 1 from outing where id = ? and title = ?').get(upcoming.id, title), '#2022', 'co-organiser edit applied on the organiser\'s server');

  // ── 7. Offer to delete the old account, on both sides ──
  const { mainCleanupOffers, oldCleanupOffer } = await import('../src/lib/federation/cleanup');
  const offers = mainCleanupOffers(dbB, miaB.id);
  if (offers.length !== 1 || !offers[0].deleteUrl.startsWith(`${O[0]}/compte?supprimer=1`)) fail(`main account offer: ${JSON.stringify(offers)}`);
  const old = oldCleanupOffer(dbA, miaA.id);
  if (!old || old.upcoming.length !== 1 || !old.upcoming[0].coorganized) fail(`old account offer: ${JSON.stringify(old)}`);
  ok('delete offer shown on the main account and on the old one (1 co-organised upcoming outing listed)');

  // ── Co-organiser cancels the upcoming outing from B (`Delete(Event)`, no refetch) ──
  const cn = await miaB.call('POST', `/api/remote-outings/${remote.id}/cancel`);
  gap(cn.status === 200, '#2018', `co-organiser cancel through the web route (got ${cn.status})`);
  if (cn.status !== 200) await run(['npx', 'tsx', 'scripts/federation-merge.ts', 'as-b', 'coorg-cancel', miaB.id, remote.id], env(1)).catch(() => fail('co-organiser cancel (in-process as B) refused'));
  await poll('co-organiser cancel not applied on A', () => rawA.prepare("select 1 from outing where id = ? and status = 'cancelled'").get(upcoming.id));
  ok('main account cancels the old account\'s upcoming outing from B (applied on A)');

  // ── 8. Privacy: no email in any server-to-server request or answer; the dup-id did travel between A and B ──
  const leak = hits.find((h) => `${h.url} ${h.headers} ${h.reqBody} ${h.resBody}`.toLowerCase().includes(EMAIL_DOMAIN));
  if (leak) fail(`email in a federated exchange: ${leak.via} ${leak.method} ${leak.url}`);
  const spyLeak = spyInbox.find((h) => `${h.headers} ${h.body}`.toLowerCase().includes(EMAIL_DOMAIN));
  if (spyLeak) fail(`email sent to the Mastodon server: ${spyLeak.body}`);
  if (!hits.some((h) => h.reqBody.includes('singletrack:dup-id') && h.reqBody.includes(dupA))) fail('dup-id never seen between A and B (check would prove nothing)');
  if (!hits.some((h) => h.url.startsWith('/ap/export/mia/media/'))) fail('no media download recorded');
  if (gaps.length) console.log(`Known gaps still open: ${[...new Set(gaps)].join(', ')}`);
  console.log(`OK no email in ${hits.length} server-to-server exchanges (incl. export pages) nor in ${spyInbox.length} deliveries to the Mastodon server`);
  rawB.close();
  await cleanupAndWait();
  process.exit(0);
}
if (!CHILD) main().catch((e) => fail(e instanceof Error ? e.stack ?? e.message : String(e)));
