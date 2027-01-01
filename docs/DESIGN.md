# Design notes

## Steam collections

The Steam client keeps collections in
`Steam/userdata/<accountid>/config/cloudstorage/cloud-storage-namespace-1.json`. There is no Web API for them, so a script on the PC uploads this file (`scripts/sync-collections.ps1` → `POST /api/collections/import`).

- **File shape:** a JSON array of `[key, entry]` pairs. Collections are the keys `user-collections.<id>`; `entry.value` is a JSON string `{ id, name, added: appid[], removed: appid[], filterSpec? }`. Deleted collections have `entry.is_deleted: true`.
- **Built-ins:** `favorite` (Favorites) and `hidden` (Hidden).
- **Manual collections** list their games in `added`.
- **Dynamic collections** have a `filterSpec`: `{ nFormatVersion: 2, strSearchText, filterGroups }`, where `filterGroups` is 9 groups of `{ rgOptions: number[], bAcceptUnion: boolean }`. Groups with no options don't filter. Groups seen so far:
  - group 1: play state (`4` = unplayed);
  - group 2: features. These are the Steam client's own IDs, not store category IDs: 3 VR, 5 Workshop, 7 Single-player, 8 Multi-player, 9 Co-op. `server/src/steam/dynamic.ts` maps each one to the store categories it covers. The mapping is inferred, not confirmed by Valve;
  - group 4: store tag IDs (`1625` = Platformer). These are the same IDs the store browse API returns.

  So dynamic collections can be evaluated on the server. `added`/`removed` are manual overrides on top of the filter. An unknown group or option makes a collection "can't evaluate" rather than guessed.
- **`bAcceptUnion`** is read as `true` = any of the options, `false` = all of them. The owner chose this reading over any-of (on their library, "Multiplayer" with features 8 and 9 counts 446 games all-of and 678 any-of). It hasn't been checked against the Steam client's counts.
- The Steam client leaves Hidden games out of other collections, so dynamic counts leave them out too.
- The folder name under `userdata` is the 32-bit account ID; SteamID64 = `76561197960265728 + accountId`.

## Data sources

| Data | Source | Notes |
|---|---|---|
| Owned games, playtime, last played | `IPlayerService/GetOwnedGames/v1` | Key + SteamID64. Needs the profile's Game details to be public. |
| Type, tags, categories, basic info, assets, release date | `IStoreBrowseService/GetItems/v1` | 50 apps a request, no key. `include_tag_count`, `include_basic_info`, `include_assets`, `include_release`, `include_categories`, `include_reviews`. A 1.7k-game library takes about 40 s. |
| Tag names | `IStoreService/GetTagList/v1` | Cache it. |
| Store page (description, screenshots, genres, Metacritic) | `store.steampowered.com/api/appdetails` | ~200 requests per 5 min. Crawled at 1 request every 1.5 s, games and mods only, unplayed first; refreshed monthly. |
| Achievements | `ISteamUserStats/GetPlayerAchievements`, `GetSchemaForGame`, `GetGlobalAchievementPercentagesForApp` | On demand when a game page opens; cache for a day. |
| Artwork | Steam CDN (`header.jpg`, `library_600x900.jpg`, `library_hero.jpg`, `logo.png`) | Newer apps use hashed asset paths; take them from GetItems `assets` when the plain path 404s. |
| Time to beat, co-op details (optional) | IGDB `external_games`, `game_time_to_beats`, `multiplayer_modes` | Twitch application token. 4 requests a second, 500 rows a request. See below. |

## IGDB

`server/src/igdb.ts`, stored in the `igdb` table (one row per game, refreshed monthly; no `igdb_id` means IGDB doesn't have it). IGDB's FAQ allows storing the data and prefers it.

- **Matching** is by Steam app ID: `external_games` with `external_game_source = 1` (Steam), where `uid` is the app ID. When an app is linked to several IGDB games, the lowest ID wins. On the owner's library 1,659 of 1,690 games match.
- **Time to beat** is in seconds: `hastily`, `normally`, `completely`, and `count` submissions. About half the library has one, mostly from fewer than 5 people, so the page shows the count and calls those rough. The spin filter goes by `normally`, else `hastily`; a game with only `completely` counts as having no time. Averages over 1,000 hours (typos, jokes, endless games) are treated as unknown when read.
- **Co-op:** Steam's store categories (9 Co-op, 38 online, 39 shared/split screen, 48 LAN) decide whether a game has co-op and which kinds. IGDB adds player counts, campaign, drop-in and split screen. It names the kinds only when Steam just says "Co-op", and stands in for Steam only when the game has no categories.
- `multiplayer_modes` has one record per platform. Only PC records (Windows, else Mac, else Linux) or ones with no platform are used. A count of 0 means nobody filled it in.
- IGDB's "no" is often a blank (it says Portal 2 has no co-op campaign), so the page lists only the yeses.
- **Not used:** HowLongToBeat has no API and puts a bot check in front of its search, and Co-Optimus refuses automated requests. Game pages link to searches for both instead.

## User reviews

From GetItems `reviews.summary_filtered`: all languages, without the off-topic reviews Steam filters out. Read from `items_json`, so they refresh monthly with the rest of the store data. The library sorts by percent positive pulled toward 50 when there are few reviews (`p - (p - 50) * 2^-log10(n + 1)`), so 100% of 3 reviews doesn't beat 98% of 400,000; the page shows Steam's own percentage. Games without a time or reviews sort last in both directions.

## Library filters

The library filters in the browser (`web/src/matching.ts`), the spin on the server (`buildPool`). The time, co-op, Deck and tag rules must stay the same in both; a test in `igdb.test.ts` compares them over every combination. The controls are shared too (`web/src/filters.tsx`).

**Spin from these** passes the library's filters in the address and shows the size of the pool they leave, which is smaller than the list because spins skip played, finished and ruled-out games. It's hidden during a text search, for "Played" and for the Hidden collection, which a spin can't follow. Exclude VR stays the Spin page's own setting. Both pages remember their filters in the browser, separately; the library's search text isn't remembered.

## Store item types

GetItems `type`: 0 game, 1 demo/trial, 2 mod, 4 DLC, 6 software, 11 soundtrack, 12 playtest or test server, 14 game with an older store listing. Delisted apps have no type. The pool counts games, mods and delisted apps as playable (`PLAYABLE_TYPES`).

## Randomizer pool

Built in M3 (`server/src/randomizer.ts`). The server picks with `crypto.randomInt` and records every pick in `picks` (with the spin's filters). "Not tonight" and "Never" write `exclusions` rows: Not tonight with an `until`, Never without one. A later Not tonight never weakens an existing Never. Excluded collections default to the auto-detected list until the owner saves their own.


1. Owned games with playtime ≤ a threshold (default 0 minutes; adjustable, because a 2-minute launch isn't "played").
2. Minus games in excluded collections. By default these are Hidden, plus manual collections whose name reads as finished or ruled out (*Completed*, *Done*, *Never*, *Abandoned*, *Dropped*…); see `defaultExcludedCollectionIds`. Editable in Settings.
3. "Include hidden" toggle on the spin panel, off by default.
4. Minus non-games (DLC, tools, soundtracks), the app's own **Never** and **Not tonight** marks, and games in the tier list's **Never again** tier.
5. Optional filters. The panel keeps the per-spin ones in view (collection, time, co-op) and the rest behind "Filters", where anything switched on also shows as a removable chip. Filters live in the address and are remembered in the browser; opening the page with filters in the address uses those, without replacing the remembered ones:
   - **Tags:** any of / all of, listing only the tags present in the current pool, with counts. Store genres are folded into the matching tags.
   - **Collection:** pick only from one ("next games").
   - **Exclude VR:** leaves out Steam category 54 (VR Only). Category 53 (VR Supported) means a headset is optional, so those stay; category 31 is the older catch-all and is ignored.
   - **Steam Deck:** `platforms.steam_deck_compat_category` from GetItems, stored as `apps.deck_compat` (3 Verified, 2 Playable, 1 Unsupported, 0 unknown). "Verified" keeps 3; "Verified or Playable" keeps 2 and 3. Games Steam hasn't rated are left out while the filter is on.
   - **Seed word:** replaces chance with SHA-256 of the normalized phrase. Same phrase and same pool, same game.
   - **Time to beat:** at most this many hours. Games with no time are left out unless you include them; the panel says how many there are.
   - **Co-op:** any, online, local or LAN, and optionally at least 3, 4, 6 or 8 players. With a group size, games whose count isn't known are left out.
   - Minimum review score (not built).

### Spin styles

The pick is always the first draw (random or seeded), so the style changes what's shown, never which game wins: the same seed gives the same game in both.

- **Reel:** 36 cards from the pool with the pick fifth from the end.
- **Three-reel slot:** the genre reel lands on the pick's genre, the era reel on its release decade, and the game reel shows games sharing both (or failing that the genre, or any). A genre is the game's most-voted tag from a list of specific Steam genres (Metroidvania, Roguelike, Point & Click…); if it has none, a broad one (Action, Strategy…); else "Other". Decades come from `original_release_date`, or `steam_release_date` when Steam sends 0 for the original.

## Taste

`server/src/taste.ts`. Tier scores: S 3, A 2, B 0.5, C −0.5, D −1.25, F −2, Never again −3. A tag's affinity is the sum, over ranked games carrying it among their top 10 tags, of (tier score − the average tier score), divided by (games carrying it + 3), so a tag on one S game proves little. A backlog game's score is the sum of its top 10 tags' affinities. Scores are standardized across the pool and a game's weight is e^(0.7·z), kept between 0.2 and 5 and then scaled to average 1. The weighted pick uses one uniform integer draw over the weights × 1000, so seeds still work (a seeded taste spin differs from a seeded plain one). It needs 10 ranked games. Brackets use the same weights, drawing without replacement.

## Bracket night

`POST /api/bracket` draws 16 distinct games (or the largest power of two the pool allows, at least 2) from the spin filters; nothing is recorded. The browser plays the rounds. `POST /api/bracket/winner` records the winner as a pick, with `bracket: <size>` in its filters, after checking the game is still in the pool for those filters.

## Quick rank

`web/src/quickRank.ts`. The ranked list is S to F, each in its own order, Never again left out. A new game is placed by binary search: each answer halves the range, so n ranked games take at most ⌈log₂(n + 1)⌉ questions. If the spot is inside a tier, that's its tier; if it sits between two tiers (or past either end), the last question offers the tiers from the one above to the one below. The game goes before the next ranked game when that one shares the tier, else at the tier's end. Never again stays a deliberate button.

## Wrapped

`GET /api/wrapped?period=2026|2026-12` (`server/src/wrapped.ts`), with the periods worth offering: this year and last, and every month since the first recorded activity. Periods use the server's local time. Steam keeps no history, so each part is honest about its source:

- **Played:** games whose last play falls in the period, plus any in `play_log` for it, ordered by lifetime hours. For a past year this misses games played then and again since.
- **Hours, days, streak, busiest day:** `play_log` only; `since` is set when logging started after the period did.
- **Oldest:** the earliest release among the games played.
- **Achievements:** unlock times inside the period across every stored list; the rarest three with a known global percentage; games completed when every achievement is unlocked and the last one falls in the period. `coverage` says how many of the played games have achievements stored. The `achievements` job keeps them current: after the store-items crawl it fetches every game played since 1 January last year that has no stored list or one older than its last play, newest first, 1.5 s apart, stopping after five failures in a row.
- **Tiers:** games whose tier changed in the period (`placed_at`), the S ones by lifetime hours, and the genre with the highest average tier score over every ranked game (at least three).
- **Spins:** picks in the period, Play answers and how many gained 30 minutes since, brackets, rerolls, Never.
- **Backlog:** the first and last `daily_stats` rows in the period (needs two).
- **Player type:** lifetime: the genre with the largest share of hours, and the one most over-represented in the unplayed pile.

The page builds a card for each part that has something to show; the summary card draws a 1080×1350 PNG (`web/src/wrappedImage.ts`).

## Stats

`GET /api/stats` (`server/src/report.ts`) builds the whole page in one pass (about 40 ms on a 1,700-game library):

- **Buy vs. play:** each game gets one genre, as in the slot (`genreOf`). For the ten genres with the most games, the share of all unplayed games against the share of all minutes played. Untagged and Other are left out.
- **By release year:** played and unplayed per year, every year from the oldest to the newest (empty years included), plus the undated count and the oldest unplayed game.
- **Give it another shot:** played 60 to 180 minutes and not since 365 days ago (`SHOT` in `randomizer.ts`). The same rule is a spin filter, `shot: true`, which replaces the unplayed rule and keeps every other exclusion.
- **Backlog over time / hours per month:** `daily_stats` and `play_log`, so both start when the snapshot did.
- **Spin follow-through:** picks by outcome, and for Play picks whether the game gained 30 or more minutes since (`playtime_at_pick` against today).
- **Tier mix by genre:** genres with at least three games ranked S to F, top eight by count.

Charts are hand-rolled SVG (`web/src/charts.tsx`): no chart library. Colours are validated slots for the dark panel; the tier mix uses a light-to-dark blue ramp rather than the tier list's own colours, which fail the colour-blindness checks as a series palette.

## Daily snapshot

Steam reports only lifetime totals, so history has to be recorded as it happens (`server/src/stats.ts`):

- `play_log (steamid, day, appid, minutes)`: the owned-games sync compares each game's playtime with the stored value and adds the difference to the day the game was last played. A game played on several days between syncs counts it all on the last one. Games new to the library aren't logged, since their playtime may be years old.
- `daily_stats (steamid, day, owned, unplayed, backlog, total_minutes)`: written after each owned-games sync; a later sync the same day replaces it. `backlog` is the unfiltered randomizer pool.
- A day is the local date (`TZ`) five hours earlier, so a 1 am session counts toward the evening before.

## Data model

Shared store data lives in `apps`. Everything personal is keyed by SteamID64 (`owned_games`, `collections`, `picks`, `exclusions`, `settings`, `tiers`, `achievements`, `daily_stats`, `play_log`, `game_privacy`), and `users` says who has a page. `STEAM_ID` is the owner: the admin, and the account the API key belongs to.

## Friends

- **Routes:** everything personal is registered twice, under `/api/u/<username>` and under `/api` for the owner's page. One hook decides access: your own page and the admin's reach are full, and on anyone else's page only routes marked `friends` answer. A new route is closed to friends unless it says otherwise.
- **Who's asking** is the `email` claim of the verified Access token, matched against `ADMIN_EMAIL`, then `users.email`. Anyone else gets 403. Without `ADMIN_EMAIL`, whoever gets through Access is the owner, as before v1.3, but only while there are no friends.
- **Hidden games** (`server/src/privacy.ts`): friends' requests read through a second, read-only connection whose temporary views have the tables' own names and leave the hidden games out. The page queries are the same for everyone, so a new page can't forget to filter.
- **Private games:** `GetOwnedGames` returns the key owner's private games with nothing to mark them, but `GetPlayerAchievements` answers 403 "Profile is not public" for those games alone, played or not. The `private-games` job asks about each of the owner's games weekly. Unchecked games and ones Steam can't answer for (HTTP 500) are hidden. Totals recorded by the daily snapshot aren't filtered.
- **Syncing:** each job loops over everyone, the owner first. A friend's failure is kept on their row in `users` and doesn't alert. Adding or removing someone interrupts the running sync and starts a new one; the crawls pick up where they left off.

## Auth

- **`AUTH_MODE=none`:** for LAN-only use.
- **`AUTH_MODE=cloudflare-access`:** every request needs a valid `Cf-Access-Jwt-Assertion` token, checked against the team's JWKS, issuer and AUD. The exceptions are `/api/health` and `/api/collections/import`, which uses the `SYNC_TOKEN` bearer token.
