# Design notes

## Steam collections

The Steam client keeps collections in
`Steam/userdata/<accountid>/config/cloudstorage/cloud-storage-namespace-1.json`. There is no Web API for them, so a script on the PC uploads this file (`scripts/sync-collections.ps1` → `POST /api/collections/import`).

- **File shape:** a JSON array of `[key, entry]` pairs. Collections are the keys `user-collections.<id>`; `entry.value` is a JSON string `{ id, name, added: appid[], removed: appid[], filterSpec? }`. Deleted collections have `entry.is_deleted: true`.
- **Built-ins:** `favorite` (Favorites) and `hidden` (Hidden).
- **Manual collections** list their games in `added`.
- **Dynamic collections** have a `filterSpec` with `filterGroups[].rgOptions`. Groups seen so far:
  - group 1: play state (`4` = unplayed);
  - group 2: store categories (`9` = Co-op);
  - group 4: user tag IDs (`1625` = Platformer).

  These are the same tag IDs the store browse API returns, so dynamic collections can be evaluated on the server. `added`/`removed` are manual overrides on top of the filter.
- The folder name under `userdata` is the 32-bit account ID; SteamID64 = `76561197960265728 + accountId`.

## Data sources

| Data | Source | Notes |
|---|---|---|
| Owned games, playtime, last played | `IPlayerService/GetOwnedGames/v1` | Key + SteamID64. Needs the profile's Game details to be public. |
| Tags (IDs), basic info, assets | `IStoreBrowseService/GetItems/v1` | Batched, no key. Verified in M0 (`include_tag_count`, `include_basic_info`). |
| Tag names | `IStoreService/GetTagList/v1` | Cache it. |
| Full store details (description, screenshots, genres, categories, type) | `store.steampowered.com/api/appdetails` | ~200 requests per 5 min. Crawl slowly, cache, refresh monthly. |
| Achievements | `ISteamUserStats/GetPlayerAchievements`, `GetSchemaForGame`, `GetGlobalAchievementPercentagesForApp` | On demand when a game page opens; cache for a day. |
| Artwork | Steam CDN (`header.jpg`, `library_600x900.jpg`, `library_hero.jpg`, `logo.png`) | Newer apps use hashed asset paths; take them from GetItems `assets` when the plain path 404s. |
| Time to beat (optional) | HowLongToBeat | No official API; keep optional. |

## Randomizer pool

1. Owned games with playtime ≤ a threshold (default 0 minutes; adjustable, because a 2-minute launch isn't "played").
2. Minus games in excluded collections. By default these are Hidden, plus manual collections whose name reads as finished or ruled out (*Completed*, *Done*, *Never*, *Abandoned*, *Dropped*…); see `defaultExcludedCollectionIds`. Editable in Settings.
3. "Include hidden" toggle on the spin panel, off by default.
4. Minus non-games (DLC, tools, soundtracks) and the app's own **Never** and **Not tonight** marks.
5. Optional filters:
   - **Tags:** any of / all of, listing only the tags present in the current pool, with counts. Store genres are folded into the matching tags.
   - **Collection:** pick only from one ("next games").
   - Max time to beat, and minimum review score.

## Data model

Shared store data lives in `apps`. Everything personal is keyed by SteamID64 (`owned_games`, `collections`, `picks`, `exclusions`, `settings`), so a multi-user instance would be possible later, e.g. with Sign in through Steam. Today it's single-user (`STEAM_ID`).

## Auth

- **`AUTH_MODE=none`:** for LAN-only use.
- **`AUTH_MODE=cloudflare-access`:** every request needs a valid `Cf-Access-Jwt-Assertion` token, checked against the team's JWKS, issuer and AUD. The exceptions are `/api/health` and `/api/collections/import`, which uses the `SYNC_TOKEN` bearer token.
