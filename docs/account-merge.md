# Merging two accounts from different servers (#1888, epic #1887)

Status: built (epic #1887, P2–P15), checked end to end between two servers by #1979 (§20, with its known gaps). §1–§11 are the original study (2026-11-30); the implementation notes follow. This document says what was built, in which order, and with which risks, so that one person who ended up with two singletrack accounts on two federated servers can keep **one main account**.

Scope decided by the maintainer (epic #1887): **merge into a main account**, not a continuous synchronisation of two live accounts (no standard exists for that). Upcoming outings organised by the old account **stay on the old server**, and the main account becomes their remote co-organiser.

Vocabulary used below: **old account** = the one being retired (`alice@old.example`), **main account** = the one kept (`alice@new.example`); **old server** / **new server** = their servers.

Throughout, three levels are kept apart:

- **Standard**: written in a published specification or report.
- **Common practice**: what Mastodon (and software that follows it) does, documented by that software.
- **singletrack**: our own choice, which no other software is expected to understand.

## 1. State of the art

### 1.1 What exists

| Topic | Level | What it says | Source |
|---|---|---|---|
| `Move` activity | Standard (vocabulary only) | ActivityStreams 2.0 defines `Move` ("the actor has moved object from origin to target"), nothing about accounts. | [Activity Vocabulary, `Move`](https://www.w3.org/TR/activitystreams-vocabulary/#dfn-move) |
| Account move with `Move` + `alsoKnownAs` | Common practice (Mastodon), retro-specified in FEP-7628 (extended by FEP-8965) | The **new** account first lists the old one in `alsoKnownAs` ("alias"). The **old** account then sends `Move` with `actor` = `object` = old account, `target` = new account, addressed to its followers. The receiving server checks that the new account's `alsoKnownAs` points to the old one, then makes its local followers unfollow the old account and follow the new one. The old actor carries `movedTo` = new account. | [Mastodon, ActivityPub spec, "Account migration (`Move`)"](https://docs.joinmastodon.org/spec/activitypub/); FEP-7628 / FEP-8965 as cited by the SWICG report below (the FEP text itself was not readable during the study: Codeberg served an anti-scraper page) |
| User-facing move in Mastodon | Common practice | Alias on the new account first, then "Move followers" from the old one (password required). Followers are moved automatically if their software supports `Move`, in batches for large lists; follows, blocks, mutes and bookmarks are moved by **CSV export/import**; **posts and media are not moved** ("technical limitations"). The old account becomes a redirect: no posting, cannot be followed, "profile moved" notice; a plain redirect can be cancelled, a move cannot be undone for the followers. **30-day cooldown** between two moves. The account archive (Activity Streams JSON, every 7 days) cannot be imported. | [Mastodon, "Moving or leaving accounts"](https://docs.joinmastodon.org/user/moving/) |
| "Move Actor" operation | SWICG draft report | Steps: create new actor → new actor declares `alsoKnownAs` → old actor gets `movedTo` → old actor sends `Move` to all followers → each follower's server checks `alsoKnownAs` on the new actor **and** `movedTo` on the old one → sends `Follow` to the new actor and `Undo(Follow)` to the old one → the old profile URL redirects. Optional CSV export/import of the following list. Limits: fails if the old server is down or blocked; content (text, images, video) is **not** moved. | [SWICG, "Data Portability in ActivityPub"](https://swicg.github.io/activitypub-data-portability/) |
| Content transfer between servers (LOLA) | SWICG draft report (0.3, open issues) | **Server-to-server pull**: the destination server copies the account's content from the source server, authorised by **OAuth** (scope `activitypub_account_portability`, one account), through a `migration` property on the actor (`outbox`, `content`, `following`, `blocked`, app-specific collections). Copied objects get new ids and a `previously` link to the old ones. Moving followers stays the job of `Move`, afterwards. HTTP 429 + `Retry-After` for rate limiting. | [SWICG, "LOLA Portability for ActivityPub"](https://swicg.github.io/activitypub-data-portability/lola) |
| Identity proofs | FEP (draft) | FEP-c390 links identities with cryptographic proofs. Not needed here: both actors are already proven by their own servers (see §2). Not read in full during the study (same Codeberg issue). | FEP-c390 (codeberg.org/fediverse/fep) |
| Misskey, Pixelfed | Common practice (not verified) | Both are commonly reported to accept Mastodon-style `Move`; their documentation was not checked during the study (Misskey's migration page returned 404). Treat as "probably compatible", test before claiming it. | — |

### 1.2 What Fedify gives us (2.4.5, checked)

- **Vocabulary only**: `Move` (`@fedify/vocab`), the actor properties `aliases` (serialised `alsoKnownAs`, getters `aliasIds` / `getAliases()`) and `successor` (serialised `movedTo`, getters `successorId` / `getSuccessor()`). Documented in the [Fedify vocabulary manual](https://fedify.dev/manual/vocab) (renamed properties table).
- **No move logic**: no `Move` inbox handling, no `alsoKnownAs` verification, no follower migration. Nothing in `@fedify/fedify`'s code or its [inbox manual](https://fedify.dev/manual/inbox) mentions it. All of §3 is ours to write.

**Throwaway prototype (not committed)**: a 15-line script run in the `app-dev` container built a `Person` with `aliases`, a `Person` with `successor` and a `Move`, serialised and parsed them back. Result, compact JSON-LD:

```json
{"id":"https://new.example/ap/users/alice","type":"Person","alsoKnownAs":"https://old.example/ap/users/alice"}
{"id":"https://old.example/ap/users/alice","type":"Person","movedTo":"https://new.example/ap/users/alice"}
{"id":"https://old.example/ap/users/alice#moves/1","type":"Move","actor":"https://old.example/ap/users/alice","object":"https://old.example/ap/users/alice","target":"https://new.example/ap/users/alice","to":"https://old.example/ap/users/alice/followers"}
```

This is exactly Mastodon's shape. Note: a single alias is serialised as a string, not an array; readers must accept both (Fedify's parser does).

### 1.3 Consequences for singletrack

- Friends move with **standard `Move` + `alsoKnownAs`** (interoperable with Mastodon for the actors who follow us).
- Content (tracks, outings, rides, photos, videos) has **no usable standard**: LOLA is the closest model (server-to-server pull, `previously`), but it is a draft built on OAuth. We take its **shape** (pull by the destination, collections, new ids that remember the old ones, 429) and authenticate with what we already have: **HTTP signatures of the main account**, authorised by the `movedTo` the old account published. This part is **singletrack-only**.
- Upcoming outings: nothing standard; **singletrack-only** (§6).

## 2. Proving both accounts belong to the same person

The proof must come from **both sides**, each signed in on its own server:

1. **Main account declares the old one** (`alsoKnownAs`): the person, signed in on the new server, types the old address. Alone, this proves nothing and does nothing (Mastodon: aliases are harmless and "not used for anything other than profile moves").
2. **Old account confirms** (`Move` + `movedTo`): the person, signed in on the old server **with a fresh email code** (singletrack is passwordless: a new sign-in code replaces Mastodon's password prompt), names the main account. The old server fetches the main actor **fresh (no cache)** and refuses unless its `alsoKnownAs` contains the old actor URL.

Each statement is published in an actor document served by the server that owns that account, and every activity is signed by that account's key: a third party can check both with nothing more than HTTP signatures. No shared secret, no OAuth.

**Smoother path (singletrack)**: after step 1, the new server shows a link to `https://old.example/compte/fusion?target=<main actor URL>` (same idea as `joinUrl`, §13 of `docs/federation.md`). The old server only uses `target` to pre-fill; it still checks the alias itself.

## 3. Friends: sending and receiving `Move`

### 3.1 Old server (sender)

- Sets `user.moved_to` (actor URL) and `user.moved_at`; the actor is served with `successor` (`movedTo`).
- Sends `Move { actor: old, object: old, target: main, to: old's followers }` to the inbox of **every remote actor with a friendship row** (accepted, and pending requests either way). singletrack does not keep a separate Fediverse `followers` list (§10 of `docs/federation.md`): a Mastodon account that follows us is a friendship row, so it is covered. Shared inboxes deduplicate deliveries per server.
- **Local friends of the old account** (same server) get no `Move`: the old server repoints them itself, i.e. each becomes a **remote** friend of the main account (`friendship.remote_actor_id` = main actor, a `Follow` sent to the main account). If they already are friends of the main account, nothing is created.
- Cooldown: **30 days** between two moves of the same account (Mastodon's value), and one move at a time.

### 3.2 Any server holding friends of the old account (receiver)

On `Move`, in this order (each failure = ignored + `federation_log` reason `move-invalid`):

1. Signature by the old actor, `actor` = `object`, `target` present and HTTPS, domains not blocked (§11 of `docs/federation.md`), target actor not blocked by the local user.
2. Fetch the **target** actor fresh: its `alsoKnownAs` contains the old actor. Fetch the **old** actor fresh: its `movedTo` = target (SWICG check, stricter than Mastodon, cheap).
3. Rate limits: one `Move` per old actor per 30 days (cached as `remote_actor.moved_to` / `moved_at`), and at most 10 `Move` per server per day (a server moving thousands of fake accounts gets throttled).
4. For each local friendship with the old actor:
   - an accepted friendship with the **main** actor already exists ⇒ the old row is deleted (**no duplicate**);
   - otherwise the row is **repointed** to the main actor, kept `accepted`, and a `Follow` is sent to the main account; an `Undo(Follow)` is sent to the old account (SWICG steps 6–7).
5. Remote invitations (`invitation.remote_actor_id`) and outing copies (`remote_outing`) of the old actor are **not** touched: the outings stay attributed to the old account on purpose (§6).

### 3.3 New server (main account receiving the `Follow`s)

A `Follow` arriving after a move is a normal friend request (§9 of `docs/federation.md`) and would wait for a click. To keep friendships mutual without asking, the new server **auto-accepts** a `Follow` from an actor that was a friend of the old account: the list of those friends comes from the export (§4, `friends` collection) and is stored as "expected follows" for 30 days. Accepted ⇒ `Accept` + `Follow` back, as today.

Remote software that ignores `Move` (or a server that is down for more than the retry window) simply keeps the old friendship: the old actor still exists with `movedTo`, the profile link points to the new account, and the person can add the friend again by hand.

## 4. Export / import of the data

### 4.1 What moves

| Data | Moves? | How it lands on the main account |
|---|---|---|
| Own tracks (drawn, imported; every visibility, drafts included) | Yes | New tracks owned by the main account, **same visibility**, new slugs (`/t/<slug>` is a secret link: the old one never redirects across servers) |
| Copies of synced tracks (OSM, Geotrek…) | No | They are public data, re-synced by each server |
| Past outings organised by the old account | Yes, as **history** | New `done` outings owned by the main account, frozen route (`trackSnapshot`), title, date, description, participants' **first names only**, the person's own rides, photos and videos. Invitations, `/i/` links, comments and other participants' media **stay on the old server** (see Q2) |
| Past outings joined as a guest (local or remote) | Yes, as history | The person's own ride, photos, videos and moments, attached to a solo history entry (like an app recording, `POST /api/app/rides` model) |
| Own ridden tracks (`outing_ride`, `remote_ride`) and key moments | Yes | With their times (`times`) |
| Own photos and videos | Yes | Files copied, EXIF capture time / position already extracted are kept |
| Answers to upcoming remote outings (`remote_response`) | Re-sent | The main account sends its own `Join` / `TentativeAccept` (as if it had answered); the old account's answer is withdrawn (`Leave`) only after the organiser accepts |
| Upcoming outings organised by the old account | **No** | Stay on the old server, main account = remote co-organiser (§6) |
| Remote friends | Through `Move` (§3) | — |
| Buddy book (`contact`), emails, invitation tokens, app tokens, sessions, account preferences | No | Buddy book and emails are never federated (§1 of `docs/federation.md`). Preferences are not worth a protocol |
| Comments | No | Out of federation v1 |

### 4.2 Format and transport (singletrack)

- **Pull by the new server**, LOLA-style: the old account's actor gets an `endpoints.singletrackExport` URL. It answers **only** a request signed by the actor in `movedTo` (same check as `/ap/rides/<id>`, §12 of `docs/federation.md`: `getSignedKeyOwner`), otherwise 403 (404 if the account is not moved). Implemented by #1971 under `/ap/export/<handle>`: see §13.
- **Manifest** `GET <export>`: counts and URLs of paginated collections `tracks`, `outings`, `rides`, `media`, `friends`, `responses` (each page ≤ 1 MB, ≤ 100 items, ordered by id, cursor `?after=`). Each item carries its **old id** (stored as `previously`-like provenance on the new side, for idempotence) and a version number of the format (`singletrack:export/1`).
- **Media files**: `GET <export>/media/<id>` with HTTP `Range` (resumable), photos ≤ the published size, videos the converted MP4 (≤ 150 MB each, §Short videos in `AGENTS.md`). Originals are not kept by singletrack, so nothing better exists.
- **Open window**: the export answers for **90 days** after the move (enough for a server that is down a few days), then closes. Nothing is deleted when it closes (§7).
- Rate limits on the old server: 120 requests / minute for one export, 429 + `Retry-After` beyond.
- **Downloadable archive (fallback)**: the same manifest and files in one ZIP, downloadable by the person from the old server's account page, importable by upload on the new server. Covers an old server that will shut down, and is the account-data download people expect anyway. Recommended as a later ticket, not v1 (Q4).

### 4.3 Import job (new server)

- Table `account_import` (one per merge: source actor, status `pending|running|done|failed`, cursor per collection, counters, last error, heartbeat), run by a background job **outside the request**, one at a time per server (model: `offline_job` + `offline-worker`, or the `globalThis` queue of `enqueueVideo`).
- **Idempotent**: table `account_import_item(import_id, kind, source_id, local_id)`; an item already imported is skipped, so a crash or a restart resumes where it stopped.
- **Limits**: same as the normal paths (track ≤ 100,000 points, photo / video limits, 15 videos per outing); oversize items are counted as skipped, never fatal. Disk check before starting: total announced by the manifest + 10 %, else `failed` with `errors.importNoSpace`.
- **Size** (rough order): tracks and rides a few MB, photos ~300 KB each, videos up to 150 MB each. A heavy account (500 photos, 30 videos) is ~2 GB: hours on a home connection, hence resume and progress.
- Progress page with counters; email when done.

## 5. Data model (new migrations, nothing changed in existing ones)

| Change | Side | Purpose |
|---|---|---|
| `account_alias(user_id, actor_url, created_at)` | new | `alsoKnownAs` of the main account (several allowed, like Mastodon) |
| `user.moved_to`, `user.moved_at` | old | `movedTo` + cooldown + "moved" state |
| `remote_actor.moved_to`, `remote_actor.moved_at` | any | received `Move`, cooldown, profile link |
| `account_export_grant(user_id, target_actor_url, expires_at)` | old | export window (could be derived from `moved_at`; a table allows revoking) |
| `account_import`, `account_import_item` | new | job, resume, idempotence (§4.3) |
| `expected_follow(user_id, actor_url, expires_at)` | new | auto-accepted `Follow`s (§3.3) |
| `outing_coorganizer(outing_id, remote_actor_id, created_at)` | old | remote co-organiser (§6) |
| NodeInfo `metadata.features`: `singletrack:account-move`, `singletrack:account-export`, `singletrack:co-organizer` | both | mixed versions: the UI refuses a merge if the other server does not announce them (generic check `nodeinfo.ts`) |

No email is stored or sent anywhere in these tables.

## 6. Upcoming outings: remote co-organisation

**What exists**: an outing has exactly **one local owner** (`outing.owner_id`, FK to a local `user`); `createdBy` keeps history; ownership can be handed over to a local participant (`leave.ts`, `transfer`). A remote account can answer (`Join`…), send its ride, be invited. **Nothing lets a remote account edit, cancel or invite**: on the receiving side every `Update(Event)` must come from the `attributedTo` actor.

**What is missing** (singletrack-only):

- `outing_coorganizer` on the old server; set automatically by the move for every upcoming outing owned by the old account (status `planned`, not past).
- The co-organiser receives the full Event (guest list included: first names and answers, like the organiser's page), addressed to them only.
- Actions from the co-organiser, as signed activities to the old server: `Update(Event)` **by the co-organiser** (title, description, date, meeting point, seats, visibility; never the track snapshot in v1), `Update(Event)` with `eventStatus: EventCancelled` (cancel), and `Invite(Event)` to a remote friend. The old server checks the signer is a co-organiser of that outing, applies the same rules as `service.ts`, then sends the usual `Update(Event)` to everyone, still attributed to the old actor (so that guests' servers, which check `attributedTo`, accept it).
- Personal `/i/<token>` links and the group link keep working: they live on the old server, which does not change.
- UI on the new server: `/sorties/distante/<id>` shows the organiser actions (edit, cancel, invite) when I am co-organiser.
- Rides, photos and summaries of those outings once done: they stay on the old server; the main account sees them as a remote outing, and its own ride travels as today (§12 of `docs/federation.md`).

Alternative rejected: keeping the old account usable to manage its upcoming outings. Simpler, but the person keeps two live accounts, which is what the epic wants to end.

## 7. The old account after the merge

Recommendation, modelled on Mastodon's "redirect":

- **State `moved`**: actor still served (with `movedTo`) so that signatures of its upcoming outings and pending deliveries keep working; WebFinger still answers.
- **Web**: profile pages show a "moved to `alice@new.example`" banner with a link; sign-in still works but lands on a reduced page: the merge status, the export window, **Undo the redirect**, and later **Delete the account**.
- **Writes refused**: no new track, outing, answer or friend request (the API answers `409 errors.accountMoved`). Answers of upcoming outings already given stay.
- **Undo**: possible as long as the person wants; it removes `movedTo` and the export grant, but **friends already moved stay moved** (as in Mastodon) and imported data stays on the main account.
- **Deletion**: available since #1967 (§12). The proposal to delete the old account after a merge is a separate ticket (P15).

## 8. Security

| Risk | Answer |
|---|---|
| Account theft with a fake `alsoKnownAs` (attacker's account lists the victim) | Does nothing alone: a `Move` signed **by the victim's key** is required, and the victim's server only sends it after a fresh email code (§2). |
| Old server moving its own users to an attacker | Cannot be prevented (a server controls its accounts' keys, standard trust model); the target must also list the old account, so the attacker needs a cooperating target. Receivers check `movedTo` and `alsoKnownAs` fresh. |
| Spoofed `Move` (third party) | Signature required, `actor` = `object` = signer; domain blocks apply before processing. |
| `Move` spam / loops (A → B → A) | One move per actor per 30 days, 10 per server per day, cooldown on the sender too; a target that has itself `movedTo` set is refused (no chains). |
| Export read by someone else | Served only to a signature of the `movedTo` actor, within the window, 404 otherwise; never public, never cached. |
| Huge or hostile export (new server pulling from a malicious old server) | Bounded reads (`readBounded`), page ≤ 1 MB, defensive parsing (same validators as uploads and `parseRideDocument`), HTTPS same origin as the old actor only (SSRF rule of §12), disk check. |
| Mistake | Undo the redirect (§7); a 30-day cooldown before moving again. Friends moved and data imported are not rolled back: say so on the confirmation screen. |
| Privacy of others | Other participants' photos, videos and rides are not copied (§4.1, Q2); first names only. |

## 9. User journey (screens)

1. **Main account**, user menu → "Merge another account": address field (`alice@old.example`). The server resolves it (WebFinger), checks NodeInfo features, shows name + server, then adds the alias. Next screen: "Confirm on old.example" button (link of §2) and a pending status.
2. **Old server** `/compte/fusion?target=…`: sign-in (or fresh code), summary of what happens (N friends move, N tracks / N past outings / N photos and videos copied, N upcoming outings stay here with `alice@new.example` as co-organiser), irreversible points, "Merge" button.
3. **Main account**: import progress (counters per kind, resumes alone), then "Done" with links to imported tracks and outings; email at the end.
4. **Old account**: moved banner + reduced page (§7).

Texts follow the existing UI rules (no explanatory copy beyond what the action needs, FR + EN).

## 10. Open questions, with recommendations

- **Q1. Merge order: alias first or move first?** Alias first (Mastodon, SWICG). Recommendation: keep it, the move is refused until the alias is visible.
- **Q2. Other participants' media on past outings**: copy them to the new server or not? They were shared with that outing's participants on the old server; copying them moves them to a server they never chose. Recommendation: **not copied in v1**, the imported history entry links to the old outing page while it exists. Maintainer decision.
- **Q3. Delete the old account**: needs a general account deletion feature (none today). Recommendation: separate ticket, after this epic.
- **Q4. Downloadable ZIP archive**: recommendation: later ticket, the signed server-to-server pull covers the merge.
- **Q5. Merge two accounts on the same server**: out of scope (no `Move` needed, a local merge is a different, simpler feature).
- **Q6. Interoperability**: Mastodon is the reference implementation; a manual check with a real Mastodon (one account following the old account) is part of the test ticket. Misskey / Pixelfed: not claimed.

## 11. Proposed sub-tickets (epic #1887)

| # | Title | Scope | After | Size |
|---|---|---|---|---|
| P2 | [Fédération][Comptes] Alias `alsoKnownAs` on the main account | `account_alias` (migration), actor `aliases`, `POST/DELETE /api/profile/aliases` (WebFinger resolution, NodeInfo `singletrack:account-move`), "Merge another account" screen step 1, tests | P1 | M |
| P3 | [Fédération][Comptes] Send `Move` and "moved" state of the old account | `/compte/fusion` page + fresh email code, fresh alias check, `user.moved_to/at`, actor `successor`, `Move` to every friendship actor, local friends repointed, 30-day cooldown, writes refused (`accountMoved`), banner, undo, tests | P2 | M |
| P4 | [Fédération][Comptes] Receive `Move`: friends switch without duplicates | inbox listener, fresh `alsoKnownAs` + `movedTo` checks, rate limits, repoint/delete friendships, `Follow` new + `Undo` old, `remote_actor.moved_to`, profile link, `federation_log`, tests (two in-memory servers) | P3 | M |
| P5 | [Fédération][Comptes] Export endpoint of the moved account | `endpoints.singletrackExport`, manifest + paginated collections (`tracks`, `outings`, `rides`, `media`, `friends`, `responses`), media with `Range`, signed by the `movedTo` actor only, 90-day window, 429, format `singletrack:export/1`, NodeInfo `singletrack:account-export`, tests | P3 | M |
| P6 | [Fédération][Comptes] Import job: tracks and rides | `account_import` + `account_import_item`, background job with resume and heartbeat, disk check, tracks (same visibility) + ridden tracks + moments, progress page, tests | P5 | M |
| P7 | [Fédération][Comptes] Import: past outings, photos, videos, answers | past outings as history (first names only), own photos/videos (files via `Range`, video re-queue if needed), guest history, re-sending answers to upcoming remote outings, email at the end, tests | P6 | M |
| P8 | [Fédération][Comptes] Auto-accept friends of the moved account | `expected_follow` filled from the export `friends` collection, auto `Accept` + `Follow` back, dedupe with existing friends, tests | P4, P5 | S |
| P9 | [Fédération][Sorties] Remote co-organiser: protocol and server | `outing_coorganizer`, set by the move, Event with guest list to the co-organiser, `Update` / cancel / `Invite` from the co-organiser applied by `service.ts` rules and re-broadcast as the organiser, NodeInfo `singletrack:co-organizer`, tests | P3 | M |
| P10 | [Fédération][Sorties] Remote co-organiser: UI on `/sorties/distante/<id>` | edit / cancel / invite when I am co-organiser, guest list, FR + EN texts, e2e | P9 | M |
| P11 | [Fédération][Comptes] Two-instance test, docs and Mastodon check | full merge in `scripts/federation-two-instances.ts` (alias → move → friends → import → co-organiser), `docs/federation.md` section, `AGENTS.md`, manual check with a real Mastodon follower | P4–P10 | S |
| P12 | [MEP] Release of the account merge | release procedure | P11 | S |
| — | [Humain] Decisions Q2 (others' media) and Q3 (delete the old account) | maintainer decisions with the recommendations above | — | — |

Independent of this epic but needed for §7: **account deletion** (general feature), to open as its own epic if the maintainer wants it.

## 9. Implementation log

- **P2 (#1965) — alias on the main account.** `account_alias` (published as `alsoKnownAs` by the actor dispatcher) and `account_alias_challenge` (migration `0040`). `src/lib/federation/alias.ts`: `startAlias` (address / actor URL via `parseFriendInput`, own server, `privateHost`, blocked domains, WebFinger resolution, max 5 aliases, 30 s between codes) emails a fresh 6-digit code (hash only, 10 min, 3 attempts); `confirmAlias` records the alias; `removeAlias` needs only the session. API `GET|POST|PUT /api/profile/aliases`, `DELETE /api/profile/aliases/<id>`. Screen `/compte/fusion` (step 1, `AccountMerge`). Tests `tests/account-alias.test.ts`, `tests/federation-fedify.test.ts`.

### Duplicate id (#1966, step P11)

Each account has `user.dup_id` = scrypt (N=2^15, r=8, p=1, 32 bytes, fixed salt `singletrack:dup-id:v1`, hex) of the normalised email (lower case, all whitespace removed). The parameters are part of the protocol: every singletrack server computes the same value. It is computed at sign-up and on email change (`databaseHooks`), and for existing accounts by a start-up catch-up (`backfillDupIds`, background). `user.dup_id_email` remembers the normalised email it came from.

It is attached (`PropertyValue` named `singletrack:dup-id`) to `Follow`/`Accept` and `Join`/`TentativeAccept`/`Leave` **only if the recipient's NodeInfo announces `singletrack:dup-id`** (never Mastodon & co); the email never leaves the server. On receipt it is stored (`remote_actor_dup_id`) and compared with local accounts; a hit creates an `account_duplicate` row (`new` | `refused` | `linked`), also created when a local id is computed after the remote one. A match is only a proposal; nothing is automatic (banner/email = P12, account screen = P13).

**Screens (#1969)**: `/compte` Options shows a "Duplicate accounts" section (`AccountDuplicates`, one line per server: `handle@domain`, detection date, state; "Link accounts" → `/compte/fusion`, "It's not me" ⇒ `refused`, greyed but kept, undoable; `PUT /api/profile/duplicates`, own rows only, `linked` never changes). Admin `/admin/doublons` (`ADMIN_EMAILS`, 404 otherwise): accounts with a match, servers, read only. Code `src/lib/federation/duplicates.ts`, test `tests/duplicates-view.test.ts`.

**Banner, email and choice screen (#1973)**: `account_duplicate.banner_closed_at` / `notified_at` (migration `0046`). On a new match `notifyDuplicate` (`duplicate-notify.ts`) sends **one email per account, ever** (link to `/compte/fusion?with=<id>`, nothing to confirm). `DuplicateBanner` in the private layout shows the newest `new` match whose banner is open: "Link" → choice screen, "It's not me" ⇒ `refused`, cross ⇒ `PUT /api/profile/duplicates {id, close: true}` (never comes back; the match stays in the options). Moved accounts see no banner. `/compte/fusion?with=&main=local|remote` (`DuplicateChoice`): both accounts (server, creation date, tracks/rides counts, detection date), then the guidance: main = this account ⇒ alias here (address prefilled) + Move on the other server (link); main = the other ⇒ alias there (link) + Move here (address prefilled). The existing email codes stay the only proof. Detection is symmetric: each server matches on its own. Test `tests/duplicate-banner.test.ts`.

**Privacy limit**: the id is deterministic, so an admin of another singletrack server who suspects a precise address can hash it and compare. The slow hash only makes mass guessing costly; this was accepted.

## Implementation notes

- **P3 (#1968)**: `src/lib/federation/move.ts` (`startMove` → fresh code by email + fresh `alsoKnownAs` check of the main actor, `confirmMove` → alias checked again, `user.moved_to` / `moved_at`, `Move` to every remote friendship actor through `safeDeliver` (`Outbound` `move`), local friends repointed to the main account without duplicate, `cancelMove`). Routes `/api/profile/move` (GET/POST/PUT/DELETE, `assertUser({ allowMoved: true })`), step 2 on `/compte/fusion` (`AccountMove`), banner `MovedBanner` in the private layout. Actor serves `successor` (`movedTo`). Writes: `src/proxy.ts` flags non-read `/api` requests with `x-st-write`; `assertUser` then throws `AccountMovedError` (403 `accountMoved`) for a moved account. 30-day cooldown from `moved_at`; cancelling does not reset it and does not undo what the move already did (remote servers keep their `Move` effect; local friends stay repointed).

- **P5 (#1971)**: export endpoint, see §13.
- **P6 (#1974)**: import of tracks and ridden tracks, see §15.

## 13. Export endpoint of a moved account (#1971)

Code: `src/lib/federation/export.ts` (rules and data), `src/lib/federation/export-http.ts` (HTTP), routes `src/app/ap/export/[handle]/…`. Tests `tests/account-export.test.ts`. Format `singletrack:export/1`, announced by NodeInfo `metadata.features` `singletrack:account-export`.

**URLs** (on the old server, derived from the old actor `https://old/ap/users/<handle>`; Fedify's `Endpoints` has no room for a custom `singletrackExport` entry, so the URL is a convention):

| URL | Answer |
|---|---|
| `GET /ap/export/<handle>` | manifest: `actor`, `movedTo`, `expiresAt`, `pageItems` (100), `pageBytes` (1 MB), and per collection `{ count, bytes, first }` (`bytes` = size of its JSON items; media also `fileBytes` = total of the files) |
| `GET /ap/export/<handle>/<collection>[?after=<id>]` | page `{ format, type: "singletrack:ExportPage", id, collection, items, next }`: items with an id above `after`, ordered by id, ≤ 100 items and ≈ 1 MB (at least one item), `next` = following page or `null` |
| `GET /ap/export/<handle>/media/<id>` | the file (`image/jpeg` photo at its published size, `video/mp4` converted video), `Accept-Ranges: bytes`, `Range` ⇒ 206, unsatisfiable ⇒ 416 |

**Access** (checked on every request, `Cache-Control: no-store`): the request must carry an HTTP signature whose key belongs to the actor in the account's `movedTo` (Fedify `getSignedKeyOwner`, request rebuilt on the public origin). Unknown handle, account not moved or move cancelled ⇒ **404**; no signature or any other signer ⇒ **403**; 90 days after `moved_at` ⇒ **410** (no table: the window is derived from `user.moved_at`; cancelling the move clears `moved_to`, so the export closes at once). `FEDERATION=off` ⇒ 404. Rate limits: 120 requests / minute per IP before the signature check and 120 per export after it, then **429** + `Retry-After: 60`. The proxy hands `/ap/export/*` to these Next routes (never to Fedify, never to `/login`).

**Collections** (each item carries its old `id` and a `kind`; the importer keeps it for idempotence):

- `tracks` (`track`): my own tracks (drawn, imported, edited copies), every visibility and drafts; never copies of synced sources (OSM, Geotrek, Utagawa, DATAtourisme). Geometry, stats, visibility, status, difficulty, licence / attribution, dates.
- `outings`: past, not cancelled outings of this server that I organised (`role: organizer`) or joined with yes / maybe (`role: guest`): title, description, date, meeting point, level, e-bike, visibility, frozen route (`track` = `trackSnapshot`), `participants` = first name, answer, `organizer`, `me` (never an email nor a link). Plus past remote outings I joined (`kind: remoteOuting`: `eventUrl`, `organizer` actor, cached details).
- `rides`: my own ridden tracks only (as organiser, or through my invitations), with `times` and key `moments`; my rides on remote outings (`kind: remoteRide`, `eventUrl`). Never another participant's ride.
- `media`: photos and ready videos of the past local outings above, **every participant's** (maintainer's decision Q2, 2026-12-02: same person, take everything), with `author` (first name), `mine`, size, capture time, position, `durationMs`, `contentType`, `size`, `url`. Pending / failed videos are left out. Media of remote outings are not here (they live on the organiser's server).
- `friends`: accepted friendships as actor URLs (`actor`, `name`): a local friend as `https://old/ap/users/<handle>` (no handle ⇒ skipped), a remote one as its actor. Used by P8 (expected `Follow`s).
- `responses`: my answers (yes / maybe / no) to **upcoming** remote outings: `eventUrl`, `answer`, `state`, `startsAt`, to be sent again by the main account.

Not exported: emails, buddy book, invitation tokens and links, comments, preferences, sessions, app tokens.

## 12. Account deletion (#1967)

Settings → "Delete my account": a first tap emails a fresh 6-digit code (10 min, 3 attempts, one per 30 s), the code confirms (`POST` / `DELETE /api/profile/delete`, open to a moved account). Irreversible. Code: `src/lib/account-delete.ts`, UI `src/components/account/account-delete.tsx`, tests `tests/account-delete.test.ts`.

- **Erased**: sessions, sign-in data, keys, friends (local and remote), buddy-book links, paired app devices, preferences; tracks that are not public (private, friends, drafts); my ridden tracks, photos (files and thumbnails), videos (files), messages; my answers as a guest on other people's outings.
- **Kept, anonymised**: public tracks I drew (`created_by` cleared); past outings I organised that other participants took part in (no organiser any more, so their history stays; media of others stays). A private past outing nobody else took part in is erased with its media folder.
- **Upcoming outings I organise**: cancelled first through `cancelOuting` (account participants emailed, `Update(Event)` with the cancelled status sent), then handled like past ones.
- **Federation**: `Delete(actor)` (object = the actor itself) is delivered to every remote account that knows this one (remote friends, organisers of outings I joined, remote guests of my outings). On receipt (`onActorDeleted`, only when the object is the sender), the remote account row is erased, which cascades to the friendship, its invitations and the outings cached from it. The actor URL then answers **410** with a `Tombstone` (`deleted_account`, `src/proxy.ts`); the handles (current and former) are never reused.
- **Moved account** (#1968): may be deleted; the tombstone replaces the `movedTo` redirect (friends were already repointed by the `Move`).
- The migrated database keeps `NO ACTION` on `outing.owner_id`, `invitation.user_id`, `invitation.created_by_user_id` and `contact.user_id` (the schema says `set null`): the deletion clears them explicitly.
- Not covered: a manual database backup is untouched; deletion by an admin.

## 14. Remote co-organiser, server side (#1972)

`outing_coorganizer` (migration `0045`, `src/lib/federation/coorganizer.ts`). `confirmMove` makes the main actor co-organiser of every upcoming `planned` outing owned by the old account (`grantCoorganizer`). The inbox then accepts, **only from a signed co-organiser of that outing**: `Update(Event)` (title, description, date, meeting point, level, e-bike, seats, visibility; `status: cancelled` cancels; never the track, never making it public; the Event's `attributedTo` must be the signer), `Delete(Event)` (= cancel) and `Invite` (`object` = Event, `target` = a remote actor already known here ⇒ `remote` invitation + Event sent to its server). Closed outings are refused. The change is applied as the organiser's, then the usual `Update(Event)` goes to every recipient, still attributed to the old actor. Personal and group links are untouched. Refusals are logged (`invalid`, activity `Coorganizer`). UI: P10. Tests `tests/coorganizer.test.ts`.

## 15. Import on the main account: tracks and ridden tracks (#1974)

Code: `src/lib/federation/import.ts`, route `/api/profile/import` (`GET` progress, `POST` start / resume / re-run), UI step 3 of `/compte/fusion` (`AccountImport`, polled every 3 s while running), tables `account_import` / `account_import_item` (migration `0047`). Tests `tests/account-import.test.ts`.

- **Trigger**: the "Import my data" button (no automatic start: a `Move` is received by the *friends'* servers, never by the main account's). `startImport` needs an alias (step 1) **and** a fresh read of that old actor showing `movedTo` = this account; the export URL is derived from the actor URL (`/ap/users/<h>` ⇒ `/ap/export/<h>`, HTTPS, public host).
- **Job**: one row per (account, old actor); status `pending|running|done|failed`, `progress.<collection>` = `{ total, done, skipped, failed, next, finished }`, `next` = the next page to read = the resume point (saved after every page, with a heartbeat). Run in the background on a `globalThis` promise chain, one at a time (model `enqueueVideo`); `instrumentation.ts` re-queues `pending`/`running` jobs at start-up (`resumePendingImports`). A re-run restarts from the first page but skips what `account_import_item(import_id, kind, source_id)` already holds. A failure (`importUnreachable` after 3 retries with backoff, `importNotMoved` 403/404, `importClosed` 410, `importBadPage`, `importNoSpace`) leaves the job `failed` and resumable by the button; 429 waits for `Retry-After`.
- **Disk**: before writing, free space (`statfs` of the database folder) must exceed the manifest's announced JSON size + 10 %, else `failed` / `importNoSpace`, nothing written.
- **Reads**: signed GET (the main account's key), no redirect, 20 s, ≤ 3 MB; a `next` URL outside the export URL is refused. Items are validated like uploads (`sanitizeGeometry` ≤ 100,000 points, enums, lengths); an invalid item counts as `failed`, never stops the job.
- **Tracks**: new `track` rows owned by the main account (`upsertTrack`, no IGN call), **same visibility and draft status**, new random slugs (so no slug collision), source `gpx`/`manual`/`edited` kept (parent link not kept), original `createdAt`/`updatedAt` kept, `raw` = `{ importedFrom, previousId }` (a crash between the insert and the item row cannot duplicate on resume).
- **Ridden tracks**: the outings are P7's, so each ride becomes a **solo past history outing** (enriched by its outing since #1977, §17) (private, like an app recording: `insertSoloOuting`, shared with `createSoloOutingFromRide`) named after the old outing (`title` / `startsAt` were added to ride items of the export, backwards compatible), with times and key moments; `client_id` = deterministic UUID of (job, source id). P7 must attach media to these entries (via `account_import_item` `kind='ride'`, `local_id` = outing slug) rather than create a second one.

## 17. Import: past outings, photos, videos and answers (#1977)

Same job as §15 (`src/lib/federation/import.ts`), collections read in this order: `tracks`, `rides`, `outings`, `media`, `friends`, `responses`. Progress of each is shown on step 3 of `/compte/fusion`. Tests `tests/account-import.test.ts`.

- **Past outings** (`outings`): each becomes a **history outing** of the main account: private (`invite`), status `done`, owned by the main account, nothing sent to anyone (no mail, no federation). When my ride of that outing was imported (§15), its solo entry is **enriched** (title, description, date, meeting point, level, e-bike, frozen route) instead of creating a second one: the ride import records an `account_import_item` `kind='rideOuting'` (source = old outing id, local = the entry's slug), also for rides imported before #1977 when the import is run again. Otherwise a new entry is created (`client_id` = deterministic UUID, crash-safe). Other participants become invitations carrying only their **first name and answer** (no email, no account, a random token hash nobody holds), so "Who's coming" and the gallery name them. Past remote outings I joined are kept the same way (no participants). The old organiser of an outing I only joined appears as a participant; the main account is the owner of its history entry.
- **Photos and videos** (`media`), **every participant's** (maintainer's decision Q2, 2026-12-02: same person, take everything). Risk accepted by the maintainer: media of third parties are copied to another server; they stay inside a private history outing of the main account. Each file is fetched by a signed GET (`downloadWithFedify`: no redirect, streamed to `<MEDIA_DIR>/tmp`, capped at the upload limits 10 MB / 150 MB), retried on 429 / network errors (3 tries, then the job stops `importUnreachable`, resumable), 404 ⇒ item failed. Photos: the published JPEG is kept as is (checked by sharp), thumbnail rebuilt. Videos: the converted MP4 is kept as is (**never converted again**, `status: ready`, `encoder` empty), only the thumbnail is extracted by ffmpeg (best effort). Capture time, position and duration are kept, so the summary player places them. Mine ⇒ authored by the main account; someone else's ⇒ tied to their participant invitation (same first name), else to nobody (the owner can still delete). Media id = deterministic UUID of (job, old id): a re-run fetches nothing again.
- **Disk check**: the manifest's `media.fileBytes` is added to the announced JSON size (+ 10 %).
- **Answers** (`responses`, upcoming remote outings): sent again by the main account through `resolveJoinTarget` without a claim (the Event is read with the main account's key, cached, then `Join` / `TentativeAccept` / `Leave`). An Event the organiser's server does not show to the main account (non-public outing) counts as failed: the old account's answer stays valid there, and the outing is reachable through the co-organiser / move flow.
- **Not done**: other participants' ridden tracks (the export never carries them, §13), comments, an email at the end of the import.

## 16. Friends of the old account: automatic accept (#1975)

Table `expected_follow` (migration `0048`: user, exact `actor_url`, source actor, `expires_at` = +90 days, unique per user + actor). The import (§15) reads the export's `friends` collection (`importFriend`, https only, never the old account itself nor a blocked domain) and records each friend's exact actor URL. In `onFollow` (`src/lib/federation/friends.ts`), a `Follow` from an actor listed (and not expired) creates the friendship already `accepted`, sends `Accept` and consumes the entry (single use); anyone else follows the normal request flow (quota, pending). A `Follow` that arrived **before** the import is accepted when its actor gets listed (`acceptPendingExpected`). Entries are purged at each import start (`purgeExpectedFollows`); an expired one is ignored. Tests `tests/expected-follow.test.ts`.

## 18. After the merge: offer to delete the old account (#1978)

An **offer**, never forced (maintainer's decision Q3, 2026-12-02). Code `src/lib/federation/cleanup.ts`, card `AccountCleanup` at the top of `/compte/fusion`, migration `0049`. Tests `tests/account-cleanup.test.ts`.

- **Main account**: offered for an import that is `done` with every collection finished and **no failed item** (`importComplete`); a partial or failed import never offers it. "Delete" opens the old server's Options page with the deletion open (`https://old/compte?supprimer=1#account-delete`): the deletion itself is §12 there (emailed code). "Keep the redirect" sets `account_import.cleanup_kept_at` and the offer is gone. The import card refreshes the page when the job ends, so the offer appears without a reload.
- **Old account**: its server cannot see the import's outcome, so it offers once the main account has read **every export collection to its last page** (`user.export_read`, recorded by the export's page handler for the `movedTo` signer only). A new move (`confirmMove`) clears it. "Delete" leads to `/compte?supprimer=1`; "Keep the redirect" sets `user.cleanup_kept_at`: the account stays a read-only redirect, no more offer. `POST /api/profile/cleanup` (`{ importId }` on the main account, no body on the old one; `allowMoved`; nothing to dismiss ⇒ 404).
- **Upcoming outings**: the deletion form (`AccountDelete`) lists the upcoming outings it would cancel (`upcomingOwnedOutings`), co-organised ones (§14, `outing_coorganizer`) flagged; the old account's offer shows their count.

## 19. Remote co-organiser, screens (#1976)

The organiser's server sends each co-organiser its own copy of the `Event` (`publishOuting`: addressed to that actor alone, `ext.coorg: true`, even when the outing is "invitation only"). `onEvent` stores it as `remote_outing.coorg_user_id` (migration `0050`, the local account named in the addressing); the flag is never cleared by a copy without it. `listRemoteOutings` then shows the outing to that account whatever its visibility and returns `coorganizer`. On `/sorties/distante/<id>` (and the card in `/sorties`) a "Co-organiser" badge appears, and, while the outing is planned and open, `RemoteCoorganizer` offers **edit** (title, date, time, meeting point, seats), **cancel** (confirmation) and, unless "invitation only", a `ShareCard` of `https://<organiser server>/?o=<id>`. Routes `PATCH /api/remote-outings/<id>` and `POST /api/remote-outings/<id>/cancel` (`coorganizerEdit` / `coorganizerCancel`, rate-limited, 403 for a plain participant): a signed `Update(Event)` attributed to my actor / a `Delete(Event)` to the organiser's server, which re-checks (#1972) and re-publishes as the organiser; the local copy follows at once. Tests `tests/remote-coorganizer.test.ts`.

## User journey and limits (summary)

1. Both accounts exist with the same email: the first federated exchange between them (a friend request, an answer to an outing) makes each server propose the other account (banner, email, Options). Nothing happens automatically.
2. On the choice screen (`/compte/fusion?with=`), pick the main account. On the **main** account: declare the old one (alias, emailed code).
3. On the **old** account: move to the main one (emailed code). Friends follow, the old account becomes a read-only redirect, and its upcoming outings stay where they are, co-organised by the main account.
4. On the **main** account: "Import my data" (tracks, ridden tracks, past outings with everyone's photos and videos, answers to upcoming remote outings, friends to accept).
5. Then, optionally, delete the old account (offered on both sides once the import is complete), or keep the redirect.

Limits: the duplicate id is a deterministic hash of the email, so an admin of another singletrack server who already knows an address can test it (§9, "Privacy limit"). Media of other participants are copied to the main account's server, inside a private history outing (maintainer's decision Q2). Moving back within 30 days is refused, and a `Move` cannot be undone for friends.

## 20. End-to-end check between two servers, privacy and Mastodon (#1979)

**Scenario**: `docker compose -f docker-compose.yml exec app-dev npx tsx scripts/federation-merge.ts` (about 3 minutes, kept apart from `federation-two-instances.ts` and from the Playwright suite: it starts its own instances, so it does not add load to `app-e2e`, see #1698). It runs two `next dev` instances, A (old account) and B (main account), each behind a **recording proxy** that serves as its public origin. Every server-to-server request and answer goes through these proxies. A third, fake **Mastodon-like server** (WebFinger, actor, NodeInfo without any `singletrack:*` feature, recording inbox) follows the old account. Emailed codes are replaced in the database by a known one, and the test's own "browser" calls go straight to Next. The chain, checked step by step:

1. Same email on A and B (different case) ⇒ the same `dup-id` on both servers.
2. B's account joins a public outing of A (`/rejoindre`): the `Join` carries the dup-id ⇒ **banner** for the old account on A, `GET /api/profile/duplicates` lists the match, and the choice screen data is ready. Another account of A gets nothing.
3. Friends of the old account: Paul on B (remote friendship) and the Mastodon account. The `Follow` sent to the Mastodon server carries **no dup-id**.
4. B chosen as main account: alias (`alsoKnownAs` visible on B's actor), then `Move` from A. A's actor carries `movedTo`, and the old account is read-only (`403 accountMoved`).
5. Friends: Paul's friendship moves to the main account; A's local friend Alice is repointed to the main account (a `Follow` reaches B); the main account co-organises the old account's upcoming outing.
6. Import on B: both tracks (visibility kept), the past outing with the old account's ridden track and **another participant's photo** (file downloaded over a signed GET).
7. Offer to delete the old account on both sides (main: import complete; old: export read to the end, one co-organised upcoming outing listed).
8. The main account cancels the upcoming outing from B (`Delete(Event)`), applied on A.
9. **Privacy**: no email (`@x.test`, any case) in any URL, header or textual body recorded between A and B (≈ 110 exchanges, export pages included), nor in anything delivered to the Mastodon server. The check proves something: the dup-id itself was seen in A↔B traffic, and media downloads went through the proxy. The Mastodon server never receives a dup-id.

**Known gaps found by the scenario** (reported as `KNOWN GAP #id`, not as failures; each becomes a strict check when its ticket is fixed):

| Ticket | Gap |
|---|---|
| #2018 | `PATCH /api/friends/<id>` and `/api/remote-outings/<id>` (edit, cancel) answer 500 on `next dev`: import cycles `friends ↔ index ↔ alias` and `outings → index → import → join-link → outings` (module-level `default*Deps`). The scenario accepts by a crossed friend request, and runs the co-organiser actions in a child process as B. |
| #2019 | A friend of the old account who lives on the main account's server is relinked as a *remote* friend of a local account, and a `Follow` bounces back to the main account as a stray request. |
| #2020 | The export's `friends` collection is empty after the move (`repointLocalFriends` and the friends' `Undo` already removed the rows), so `expected_follow` stays empty and the local friend's `Follow` is not accepted automatically. |
| #2021 | `confirmMove` grants co-organisation but sends no Event to the main account; the scenario republishes the outing from A to go on. |
| #2022 | A co-organiser's `Update(Event)` is never applied: Fedify refetches the cross-origin Event from the organiser's server (404 for an invite-only outing, unchanged copy for a public one). Cancelling (`Delete`) works. |

**Mastodon compatibility of `Move`** (checked 2026-12-03 against Mastodon's source, `main` branch; no Mastodon instance was run):

- Receiver `app/lib/activitypub/activity/move.rb`: ignores the `Move` unless `object` = the signing actor, fetches `target` fresh (`value_or_id`: string or object), requires `target.alsoKnownAs` to include the origin, then sets the redirect and runs `MoveWorker` (its local followers of the old account follow the new one). A 7-day lock per origin account prevents processing again.
- Actor parsing `app/services/activitypub/process_account_service.rb`: `alsoKnownAs` goes through `as_array(…)` + `value_or_id`, so the single string Fedify writes for one alias is read too; `movedTo` is a plain URI.
- What singletrack sends (checked by the scenario on the wire): `Move { actor = object = old actor, target = main actor (string), to = followers }`, HTTP-signed by the old actor, to every remote friendship actor, a Mastodon follower included. The main actor serves `alsoKnownAs`, and the old actor serves `movedTo` (Fedify's `successor`).
- Result: **compatible**. A Mastodon account that followed the old account will follow the main one. On the main server that `Follow` is an ordinary friend request (pending), unless the import listed that actor (§16, see #2020). Not checked: Misskey, Pixelfed, and a live Mastodon instance (none available on this homelab; the fake server checks only the shape and the delivery).
