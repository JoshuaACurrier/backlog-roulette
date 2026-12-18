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
| Type, tags, categories, basic info, assets, release date | `IStoreBrowseService/GetItems/v1` | 50 apps a request, no key. `include_tag_count`, `include_basic_info`, `include_assets`, `include_release`, `include_categories`. A 1.7k-game library takes about 40 s. |
| Tag names | `IStoreService/GetTagList/v1` | Cache it. |
| Store page (description, screenshots, genres, Metacritic) | `store.steampowered.com/api/appdetails` | ~200 requests per 5 min. Crawled at 1 request every 1.5 s, games and mods only, unplayed first; refreshed monthly. |
| Achievements | `ISteamUserStats/GetPlayerAchievements`, `GetSchemaForGame`, `GetGlobalAchievementPercentagesForApp` | On demand when a game page opens; cache for a day. |
| Artwork | Steam CDN (`header.jpg`, `library_600x900.jpg`, `library_hero.jpg`, `logo.png`) | Newer apps use hashed asset paths; take them from GetItems `assets` when the plain path 404s. |
| Time to beat (optional) | HowLongToBeat | No official API; keep optional. |

## Store item types

GetItems `type`: 0 game, 1 demo/trial, 2 mod, 4 DLC, 6 software, 11 soundtrack, 12 playtest or test server, 14 game with an older store listing. Delisted apps have no type. The pool counts games, mods and delisted apps as playable (`PLAYABLE_TYPES`).

## Randomizer pool

Built in M3 (`server/src/randomizer.ts`). The server picks with `crypto.randomInt` and records every pick in `picks` (with the spin's filters). "Not tonight" and "Never" write `exclusions` rows: Not tonight with an `until`, Never without one. A later Not tonight never weakens an existing Never. Excluded collections default to the auto-detected list until the owner saves their own.


1. Owned games with playtime ≤ a threshold (default 0 minutes; adjustable, because a 2-minute launch isn't "played").
2. Minus games in excluded collections. By default these are Hidden, plus manual collections whose name reads as finished or ruled out (*Completed*, *Done*, *Never*, *Abandoned*, *Dropped*…); see `defaultExcludedCollectionIds`. Editable in Settings.
3. "Include hidden" toggle on the spin panel, off by default.
4. Minus non-games (DLC, tools, soundtracks), the app's own **Never** and **Not tonight** marks, and games in the tier list's **Never again** tier.
5. Optional filters:
   - **Tags:** any of / all of, listing only the tags present in the current pool, with counts. Store genres are folded into the matching tags.
   - **Collection:** pick only from one ("next games").
   - **Exclude VR:** leaves out Steam category 54 (VR Only). Category 53 (VR Supported) means a headset is optional, so those stay; category 31 is the older catch-all and is ignored.
   - **Seed word:** replaces chance with SHA-256 of the normalized phrase. Same phrase and same pool, same game.
   - Max time to beat, and minimum review score.

## Data model

Shared store data lives in `apps`. Everything personal is keyed by SteamID64 (`owned_games`, `collections`, `picks`, `exclusions`, `settings`, `tiers`), so a multi-user instance would be possible later, e.g. with Sign in through Steam. Today it's single-user (`STEAM_ID`).

## Auth

- **`AUTH_MODE=none`:** for LAN-only use.
- **`AUTH_MODE=cloudflare-access`:** every request needs a valid `Cf-Access-Jwt-Assertion` token, checked against the team's JWKS, issuer and AUD. The exceptions are `/api/health` and `/api/collections/import`, which uses the `SYNC_TOKEN` bearer token.
