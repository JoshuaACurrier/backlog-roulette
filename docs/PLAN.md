# Build and deploy plan

The working plan from v0.1 to v1. The roadmap in the README tracks the same milestones; [DESIGN.md](DESIGN.md) holds the data-source notes. Each phase ends with checks that show it worked.

## Reference deployment

The plan targets this setup. Nothing in the code depends on it.

- **Host:** a Linux x86_64 Docker host (Docker 29, Compose 5) with local ext4 storage. The SQLite database lives on local disk, never on NFS/CIFS. The repo's compose file uses a named volume. The reference server overrides it with a `./data:/data` bind mount, owned by uid/gid 1000 because the image runs as `USER node`, so the backup copy job has a stable path.
- **Images:** built by GitHub Actions and pulled from GHCR. The host doesn't build them, because some hosts' AppArmor profiles break subprocess spawning inside `docker build`, and building also costs disk space.
- **Public access:** a Cloudflare Tunnel hostname behind a Cloudflare Access application, with `AUTH_MODE=cloudflare-access`. The container port is bound to loopback only, for `cloudflared`.
- **Collections sync:** the Steam PC posts over the LAN to a second, LAN-only listener on the host. It doesn't go through the tunnel, so the import route is never reachable from the internet. On the LAN listener, every route except `/api/health` and `/api/collections/import` still requires a valid Access token, so a browser there gets 401.
- **Backups:** the app writes nightly SQLite snapshots into the data volume, and a host job copies them off-box.
- **Time zone:** `TZ` is set on the container, and nightly jobs run at a local hour.

## Phase 0: groundwork

On the dev PC:

1. Node 24 locally, matching CI and Docker. Align the README and `engines` on Node 24.
2. `compose.yml` ports: `"${BIND_ADDR:-127.0.0.1}:${HOST_PORT:-8080}:8080"`. Loopback is the default, and `BIND_ADDR=0.0.0.0` is the documented opt-in for plain LAN use.
3. CI publishes `ghcr.io/joshuaacurrier/backlog-roulette:latest` and `:sha-<short>` (amd64) from `main` after typecheck, tests and build pass. The package is public.
4. Auth tests: make the JWKS injectable, sign tokens with a local key, and assert that a forged signature, wrong `aud`, wrong `iss` and an expired token are all refused. A missing token returns 401 on every route except the two exemptions.
5. Logging: Fastify `redact` for the `authorization` and `cf-access-jwt-assertion` headers. Outbound request URLs are never logged, and Steam errors already omit the query string.
6. Schema migrations with `PRAGMA user_version`. Version 1 is the current schema.
7. Tighten the auto-exclusion pattern. Drop `beat` and `played`, which catch "Beat 'em ups" and "To Be Played". Add test cases for both, plus "Completed Games", "Done With", "Never Play" and "never gonna play".
8. Collection counts subtract `removed`. Dynamic collections show "dynamic" until M1 evaluates them.

**Check:** `npm run typecheck && npm test && npm run build` passes locally and in CI, and the image appears in GHCR.

## First deploy: prove the hardware path

Deploy v0.1 plus Phase 0 before building features, so hosting problems surface early.

Server stack: `compose.yml` and `.env` only, with no repo checkout. In the server compose:

- `image: ghcr.io/joshuaacurrier/backlog-roulette:latest`
- `ports`: the loopback port for the tunnel and the LAN-IP port for the sync
- `environment: TZ=<area/city>`

Server `.env`: `STEAM_API_KEY`, `STEAM_ID`, `SYNC_TOKEN`, `AUTH_MODE=cloudflare-access`, `CF_ACCESS_TEAM_DOMAIN`, and `CF_ACCESS_AUD` (the "Application Audience (AUD) Tag" on the Access application's overview page).

Checks:

- [ ] `docker compose pull && docker compose up -d`, and the container reports `healthy`.
- [ ] The default AppArmor profile is enough: the server starts and the `node -e` healthcheck passes. Add `security_opt: [apparmor:unconfined]` only if one fails.
- [ ] Through the tunnel: the Access login appears, then the app loads.
- [ ] LAN listener: `curl http://<lan-ip>:<port>/` with no header returns 401, and with a made-up `Cf-Access-Jwt-Assertion` returns 403.
- [ ] Loopback listener, on the host: `curl http://127.0.0.1:<port>/` returns 401.
- [ ] Public hostname: `curl -sI https://<host>/` returns a 302 to the Access login, and a POST to `/api/collections/import` there also returns 302. The import only works over the LAN.
- [ ] `/api/health` returns 200 on both listeners.
- [ ] From the Steam PC: `Test-NetConnection <lan-ip> -Port <port>` succeeds, then `sync-collections.ps1 -ServerUrl http://<lan-ip>:<port> -Token <SYNC_TOKEN> -Install` uploads. The collections show in the app.
- [ ] `docker compose logs | grep -F -e "$STEAM_API_KEY" -e "$SYNC_TOKEN"` finds nothing.
- [ ] Restarting the container keeps the data.

## M1: library sync

1. **Owned games.**
   - `GetOwnedGames` upserts `apps` (name) and `owned_games` (playtime, last played).
   - Games no longer returned are removed, but only after a successful, non-empty response.
   - It runs at startup when the last sync is over 20 hours old, nightly at `SYNC_HOUR` (default 4, container-local time), and on `POST /api/sync`.
2. **Store crawl:** a restart-safe queue made of the apps whose store data is missing or over 30 days old.
   - Fast pass: `IStoreBrowseService/GetItems` in batches of 50, for type, tag IDs, **category IDs**, basic info, asset paths and release date. Everything the pool and the dynamic collections need comes from here, about 40 s for 1.7k apps.
   - Slow pass: `appdetails` at about 1 request every 1.5 s, for description, screenshots and genres; games and mods only, unplayed first. A 429 backs off for 5 minutes, up to 6 times a run. A first crawl of ~1.7k apps takes about 45 minutes.
   - Tag names from `IStoreService/GetTagList`, stored in a `tags` table.
   - Each batch is written in one transaction. Every outbound fetch gets `AbortSignal.any([shutdownSignal, AbortSignal.timeout(15_000)])`, so SIGTERM cancels requests in flight at once rather than waiting out the timeout, and the current batch rolls back. The reference server also sets `stop_grace_period: 30s` as a safety net.
3. **Dynamic collections:** evaluated on the server from `filterSpec`.
   - **File format:** 9 `filterGroups`, each with `rgOptions` and `bAcceptUnion`, plus `strSearchText`.
   - **Group 1 (play state):** `4` means unplayed, evaluated from `owned_games`.
   - **Group 4:** store tag IDs.
   - **Group 2 (features):** the Steam client's own IDs. Observed so far: 3 VR, 5 Workshop, 7 Single-player, 9 Co-op, and 8 is a multiplayer variant. They need a table mapping them to `appdetails` category IDs, confirmed against real data.
   - **Unconfirmed: what `bAcceptUnion` means.** A collection named "Multiplayer" with options `[8, 9]` and `bAcceptUnion: false` suggests that `false` might not mean "all of". Settle this by comparing the counts the Steam client shows with the server's counts under both readings.
   - Unknown groups or options mark the collection as "can't evaluate" rather than guessing.
   - Membership goes through one function, used by the library and the randomizer.
4. **Backups.** Nightly after the sync, `VACUUM INTO` the dot-file `.backlog-YYYYMMDD.tmp` in `BACKUP_DIR` (default `/data/backups`), then rename it to `backlog-YYYYMMDD.db` and keep `BACKUP_KEEP` (default 7). A host copy job should match only `backlog-????????.db`, so it never sees a partial file.
5. **Alerts (optional).** If `NOTIFY_URL` is set, POST a plain-text body when a sync, crawl or backup fails: once per failure streak, plus one recovery message.
6. **Status.** `GET /api/sync/status` returns the last owned-games sync, crawl progress (done/total), the last error and the last backup. The home page shows it.
7. **Tests:** mocked `fetch` with made-up fixtures, covering a private-profile empty response, 429 backoff, an abort partway through a batch, and dynamic evaluation for each group type.

**Status:** built on the dev PC. Against the real library, the owned sync took 0.4 s, the fast crawl 39 s, and all 12 dynamic collections evaluate. Still open: compare these counts with the Steam client (Hidden left out) to confirm the feature mapping and `bAcceptUnion`:

| Collection | Filter | All-of | Any-of |
|---|---|---|---|
| Multiplayer | features 8, 9 | 446 | 678 |
| Horror Multiplayer | features 8, 9 + 2 tags | 31 | 89 |
| Cooperative | feature 9 | 447 | |
| Single player | feature 7 | 1534 | |
| VR | feature 3 | 103 | |
| Workshop | feature 5 | 166 | |
| Unplayed | play state 4, 154 removed | 594 | |

**Check:**

- [ ] After deploy, the status shows ~1.7k owned games and the crawl moving forward. A restart mid-crawl resumes where it stopped.
- [ ] Every dynamic collection's count matches the Steam client, or the difference is explained.
- [ ] A backup file appears after the nightly run, and the host job copies it.
- [ ] The log grep for secrets still finds nothing.

## M2: library UI

**Status:** built. On the real library, `/api/library` returns 1,698 games in 453 KB in about 60 ms. Grid covers average about 110 KB, so the full background fill is about 200 MB.

- **Artwork cache** (added to M2 at the owner's request): `/api/img/:appid/capsule|header|hero` and `/api/img/:appid/shot/:n` serve from `IMAGE_CACHE_DIR`, fetching from Steam's CDN the first time.
  - Versioned URLs (`?v=`, a hash of Steam's asset path) are served `immutable`, so browsers keep them too.
  - Images Steam doesn't have are remembered for a week.
  - Size-capped by `IMAGE_CACHE_MAX_MB` (default 2 GB), removing the least recently viewed first.
  - After each sync, an `images` job fills in grid covers for every playable game, unplayed first, stopping at 80% of the cap.
  - The cache lives outside `BACKUP_DIR` and isn't backed up.
- A game page whose store page the crawl hasn't reached yet fetches it on demand.
- `/api/health` logs at warn level, so Docker's per-minute health check stays out of the log.
- `GET /api/library` returns the whole library in one response (about 1.7k compact rows). Sorting, filtering and search happen in the browser.
- `GET /api/apps/:appid` returns the store details, your playtime and the collections the game is in.
- The UI has a grid and a table view; sort by name, playtime, last played or release date; filter by collection, tag or played state; and search. The game page shows artwork, developer, publisher, description, tags and playtime.
- Artwork loads from the Steam CDN and falls back to the `GetItems` asset paths when the plain path 404s.

**Check:** the library loads in under a second on the LAN. Filters match the collection counts. The pages work on a phone.

## M3: randomizer

**Status:** built. On the real library, the default pool holds 621 games (647 with Hidden included). Tests cover 1,000 spins never returning an excluded game, Not tonight expiry and Never undo.

- `GET/PUT /api/settings`: the excluded collections (defaulting to the auto-detected ones), the playtime threshold (default 0 minutes) and the "Not tonight" duration (default 7 days).
- `GET /api/pool`: the pool size and tag counts for the current filters. The filters are tags (any of / all of), one collection and "include hidden".
- The pool is owned games at or under the playtime threshold, minus excluded collections, minus Hidden (unless "include hidden" is on), minus non-games, minus "Never" and active "Not tonight" marks.
- `POST /api/spin`: the server picks with a crypto-random draw and returns the pick plus about 30 other games for the reel animation. Each pick is recorded in `picks`.
- `POST /api/picks/:id/outcome` takes `play` (the client opens `steam://run/<appid>`), `reroll`, `not_tonight` (a time-limited exclusion) or `never` (a permanent exclusion that can be undone in Settings).
- The UI has a spin panel, the reel animation, a full-screen reveal and a history view.

**Check:** with the default settings, the pool size matches a hand count. 1,000 spins never return an excluded game. "Not tonight" expires on time.

## M3.5: seeds, VR and the tier list

**Status:** built (v0.5.0, schema version 5). Requested after trying M3.

- **Seed word.** An optional phrase on the spin panel. The server normalizes it (case, spacing, width) and draws from SHA-256 of the phrase, with rejection sampling so every game stays equally likely. The same phrase on the same pool picks the same game, and the reveal shows the hash prefix and the roll. Reroll goes back to chance and clears the phrase, since the same phrase would land on the same game.
- **Exclude VR.** Leaves out Steam category 54 (VR Only); category 53 (VR Supported) games stay. The choice sticks in the browser.
- **Reel.** The pick sits four cards from the end, and the reel stops at a random point inside it under a pointer line.
- **Tier list** (`/tiers`, `GET /api/tiers`, `PUT|DELETE /api/tiers/:appid`). One tier per owned game: S, A, B, C, F or Never again. Each row shows its newest games, as many as fit on one line, then a "+N" tile that opens the whole tier with search and sort. A tray of unranked games (recently played first, or a library search) sits beside the board. Mouse and pen drag; a click or tap opens a picker, which is also the path on touch screens and keyboards. Never again games are left out of spins. The game page has the same tier buttons and a link to the board.

**v0.5.1:** artwork leads to the game page wherever it appears (history, the spin reveal, the tier picker); the tier board keeps click-to-pick and drag. Screenshots open in a lightbox with side arrows, arrow keys and swipe, instead of a new tab. Full-size screenshots go through the disk cache as their own image kind (`shotfull`), fetched only when opened.

**Check:** the same word gives the same game and reel across case and spacing; 700 different words reach every game in the pool roughly evenly; VR-only games leave the pool and VR-optional ones stay; a game moved to Never again leaves the pool and comes back when taken off.

## M4: achievements and polish

**Status:** built in v0.6.0 (schema version 6), except How Long To Beat.

- **Achievements** (`GET /api/games/:appid/achievements`): player progress, the schema (names, icons, hidden flags) and global rarity, fetched when the game page asks and kept in `achievements` for a day (a week for games without any). When Steam is down the last good copy is served with a note. Icons go through the image cache as `ach` and `achgray`.
- **Reordering within a tier:** `tiers.position`, filled from the newest-first order on upgrade. `PUT /api/tiers/:appid` takes `before` (a game in the tier, or null for the end); without it the game goes to the front.
- **Setup messages** on the library and spin pages: no Steam key, a private profile, the first sync running, the store crawl part way, no collections imported.
- **How Long To Beat: not built.** Its search refuses clients that don't present as a browser (HTTP 403), and presenting as one would be getting around a block.

- Achievements on the game page, fetched on demand and cached for a day.
- How Long To Beat behind a flag, off by default. It has no official API.
- Empty and error states for a private profile, a missing key, no collections yet, and a crawl still running.
- Optional later: push-driven deploys (CI calls an authenticated webhook on the host, which pulls the new image).

## v0.7: snapshot, Deck filter, sound and the slot

**Status:** built (v0.7.0, schema version 7). The first of four releases requested after v0.6 (see the README roadmap).

- **Daily snapshot:** `daily_stats` and `play_log`, written by the owned-games sync. Recording starts at the first sync after the upgrade, so it ships first. The Status page shows how many days have been recorded.
- **Steam Deck filter:** GetItems now asks for platforms. Migration 7 adds `apps.deck_compat` and marks store items fetched without platform data as stale, so the next crawl refetches them (about 35 requests for 1,700 games). Until then the Deck filter matches fewer games.
- **Sound and confetti:** WebAudio ticks as cards pass the pointer (read from the strip's live transform), a thunk as each slot reel stops, a chime on the win, and a canvas confetti burst. Sound and confetti each have a switch, kept in the browser; confetti is off under reduced motion.
- **Three-reel slot:** `POST /api/spin` takes `style: "slots"` and returns genre and era strips that stop at the pick's index.
- **Fix:** Steam sends `original_release_date: 0` when it has no original date; release dates now fall back to the Steam release date (this also fixes the release column on some game pages).

**Check after deploy:** schema version 7; the store-items job refetches about 1,700 items once; `/api/pool?deck=verified` returns fewer games than the full pool; the next owned-games sync writes a `daily_stats` row (Status shows "1 day since …").

## v0.8: taste, brackets and quick rank

**Status:** built (v0.8.0, no schema change).

- **Taste-weighted spins** (`taste: true` on `/api/spin` and `/api/bracket`; `/api/pool` reports `taste.ranked`). A 409 explains when fewer than 10 games are ranked. The reveal shows the pick's chance against an average game's and the tags behind it.
- **Bracket night** (`POST /api/bracket`, `POST /api/bracket/winner`): a third mode next to Reel and Three-reel slot. Arrow keys or clicks; Back undoes the last choice; Stop leaves.
- **Quick rank** on the tier list (the button shows how many played games are unranked), and "Rank it by comparing" in a game's tier picker. Arrow keys or clicks, Back, Skip, Never again.

**v0.8.1:** the library's "new" badge reads "unplayed" (it always meant 0 minutes played, not recently bought). The three-reel slot is slower, with its reels stopping at 3.2, 5.2 and 8.2 seconds and the last one crawling in. Reels now start on a short timer instead of animation frames, which don't run in a background tab.

**Check after deploy:** health shows 0.8.0; `/api/pool` includes `taste` with the real ranked count (118). The rest is Josh in the browser: a taste-weighted spin, a bracket, and a few Quick rank answers.

## v0.9: share image and stats

**Status:** built (v0.9.0, no schema change).

- **Share image** on the tier list: a canvas PNG of the board, top 10 of each tier or every ranked game, optionally with Never again. Download, copy to the clipboard, or the system share sheet.
- **Stats page** (`/stats`, `GET /api/stats`): see DESIGN.md.
- **Give it another shot:** an option in the spin panel's collection list, and a "Spin from these" link on the Stats page (`/spin?col=_shot`).
- The daily snapshot's "unplayed" now counts only games (not DLC or tools), matching the library totals.

**Check after deploy:** health shows 0.9.0; `/api/stats` returns totals matching the library (1,698 owned) and a `backlogTrend` with the days recorded so far; `/api/pool?shot=1` returns about 150 games.

## v1.0: Wrapped

**Status:** released 18 December 2026 (v1.0.0, image `sha-f1a49fc`, no schema change). The last release requested after v0.6. Deployed and checked: the first achievements run fetched 189 of 192 games in about 5 minutes, with no errors in the logs.

- **Wrapped** (`/wrapped`, `GET /api/wrapped`): see DESIGN.md.
- **New background job, `achievements`:** runs after store-items in every sync. The first run after the upgrade fetches achievements for every game played since 1 January 2025: three Steam requests per game, 1.5 s apart, a few minutes in all. After that it only refetches games played since their last fetch.
- The share buttons (download, copy, share) are one component, used by the tier list image and Wrapped.
- **Fix:** achievement icons for newer games. Their schema still points at the old community-images path, which now returns 404; the icon is fetched from `shared.fastly.steamstatic.com/community_assets/...` instead. Icons already stored as missing are retried, because the candidate list (and with it the cache version) changed.

**Check after deploy:** health shows 1.0.0; the `achievements` job finishes with `failed` near 0 and no `last_error`; the `achievements` table grows to about the number of games played since 2025; logs show no key. Josh opens Wrapped for 2026 and December 2026.

## Environment variables added by this plan

| Variable | Default | Purpose |
|---|---|---|
| `BIND_ADDR` | `127.0.0.1` | Compose host bind address |
| `TZ` | (UTC) | Container time zone for the nightly jobs |
| `SYNC_HOUR` | `4` | Local hour of the nightly sync and backup |
| `BACKUP_DIR` | `/data/backups` | Where nightly snapshots go |
| `BACKUP_KEEP` | `7` | Snapshots to keep |
| `NOTIFY_URL` | (empty) | Optional URL that failure alerts are POSTed to as plain text |

## v1.1: D tier

**Status:** built (v1.1.0, no schema change; tiers are stored as text, so existing rankings are untouched).

- The tier list gains D between C and F: tier rows, game pages, quick rank, the share image, Wrapped and the Stats tier mix (a sixth step on the blue scale).
- D scores −1.25 for "lean on my tier list", between C (−0.5) and F (−2). Tag affinities shift slightly only as games are moved into D.

## v1.2: time to beat and co-op

**Status:** released and deployed 31 December 2026 (v1.2.0, schema 9: one new table, `igdb`, and store data marked for a refetch to get user reviews; nothing else changes).

- New optional settings `IGDB_CLIENT_ID` and `IGDB_CLIENT_SECRET` (a Twitch application). Without them the `igdb` job is skipped and nothing else changes. Treat the secret like `STEAM_API_KEY`.
- **New background job, `igdb`:** runs after store-items in every sync. The first run looks up the whole library in about 10 seconds; after that only new games and ones a month old.
- Game pages show times and co-op. The spin panel has time, co-op and group size filters.
- The first sync refetches store data for the whole library (about 40 seconds) for the user reviews. Until then the Reviews column is empty; nothing else goes blank.
- The library sorts by time to beat and user reviews, filters by time, co-op, Deck and several tags, and has a "Spin from these" button. Library links now use `?tags=` instead of `?tag=`, so an old bookmark to one tag opens unfiltered. The spin panel is one row plus a Filters section, and remembers its filters in the browser.
- Going back to v1.1 needs the pre-upgrade database snapshot: older builds refuse a newer schema.

**Check after deploy:** health shows 1.2.0 and `igdbConfigured: true`; the `igdb` job finishes with about 1,650 matched and no `last_error`; `/api/pool?maxHours=10` returns fewer games than `/api/pool`; logs show neither the secret nor a token.

## v1.3: pages for friends

**Status:** built, not deployed (v1.3.0, schema 10: two new tables, `users` and `game_privacy`; nothing existing changes).

- New setting `ADMIN_EMAIL`: the address the owner signs in to Access with. Without it everything works as before, but friends can't be added.
- Pages move to `/<username>/`. The owner's starts as `/owner/`, and old addresses such as `/library` redirect. API paths under `/api` still mean the owner's page.
- Behind Access, a token without an email address (a service token) gets 403 once `ADMIN_EMAIL` is set. `/api/health` and the collections import are unaffected.
- **New background job, `private-games`:** runs once there is a friend, about one request a second over the owner's library (about half an hour for 1,700 games), then weekly.
- Each friend needs their address in the Access policy.
- Going back to v1.2 needs the pre-upgrade database snapshot.

**Check after deploy:** health shows 1.3.0; schema 10; `users` has one row, the owner's; row counts elsewhere unchanged; the collections sync still imports; logs clean. Then the owner signs in and sees People in the menu.
