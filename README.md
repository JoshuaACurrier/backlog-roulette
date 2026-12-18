# Backlog Roulette

A self-hosted Steam library browser and backlog randomizer. It knows your **Steam collections**, so it never offers a game you filed under *Completed* or *Never Play*. Spin the reel, get one unplayed game, and start working through the backlog.

> **Status: v0.5.** Spin your backlog: the randomizer picks an unplayed game that isn't in a "done" or "never" collection, with tag and collection filters, an Exclude VR switch, an optional seed word, a reel, and a history. Rank what you've played on a drag-and-drop tier list. Browse the whole library as a grid or table with game pages and cached artwork. Next: achievements and polish; see [the roadmap](#roadmap).

## Features

- **Your whole Steam library** as a sortable, searchable grid or table, filtered by collection or tag. *(M2)*
- **Game pages:** artwork, developer and publisher, description, tags, your playtime and achievements. *(M2–M4)*
- **The randomizer.** *(M3)*
  - It picks from games you've never launched, minus the collections that mean "done" or "no thanks". Those are detected by name and can be edited.
  - Hidden games are left out unless you turn them on.
  - Narrow it by tag ("a random Adventure game") or by collection ("next games").
  - A slot-reel spin lands on the pick, and its artwork and details fill the screen.
  - Then choose **Play** (launches in Steam), **Reroll**, **Not tonight** or **Never**, and every pick is kept in a history.
- **Steam collections, including dynamic ones**, synced from your PC by a small script.
- **Self-hosted, single container, SQLite.** Optional [Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/policies/access/) login.

## How it gets your data

| What | Where from |
|---|---|
| Owned games, playtime | Steam Web API `IPlayerService/GetOwnedGames` (your API key) |
| Store info, tags | Steam store APIs (cached in SQLite, refreshed monthly) |
| Artwork | Steam CDN, cached on disk by the server (size-capped) |
| Achievements | Steam Web API `ISteamUserStats` |
| Collections | Steam stores these **only on your PC**, so `scripts/sync-collections.ps1` uploads them |

It does not use SteamDB, which has no public API.

## Requirements

- A Steam Web API key: <https://steamcommunity.com/dev/apikey>
- Your SteamID64, and your Steam profile's **Game details** set to **Public**
- Docker, or Node.js 24+ (it uses the built-in `node:sqlite`)

## Quick start (Docker)

```sh
git clone https://github.com/JoshuaACurrier/backlog-roulette.git
cd backlog-roulette
cp .env.example .env    # fill in STEAM_API_KEY, STEAM_ID, SYNC_TOKEN
                        # and set BIND_ADDR=0.0.0.0 to reach it from your network
docker compose up -d --build
```

Open `http://<server>:8080`.

The port binds to `127.0.0.1` by default, so only the host itself can reach it. That suits a tunnel or reverse proxy on the same machine. Set `BIND_ADDR=0.0.0.0` for plain LAN use.

**Prebuilt image:** every push to `main` publishes `ghcr.io/joshuaacurrier/backlog-roulette:latest` (and `:sha-<commit>`). To use it, replace `build: .` in `compose.yml` with `image: ghcr.io/joshuaacurrier/backlog-roulette:latest`, then run `docker compose pull && docker compose up -d`.

Then, on the Windows PC where Steam is installed, sync your collections. The first run saves the settings and adds an hourly scheduled task:

```powershell
.\scripts\sync-collections.ps1 -ServerUrl http://<server>:8080 -Token <SYNC_TOKEN> -Install
```

## Configuration

All settings are environment variables; see [.env.example](.env.example).

| Variable | Meaning |
|---|---|
| `STEAM_API_KEY` | Steam Web API key |
| `STEAM_ID` | SteamID64 of the library owner |
| `SYNC_TOKEN` | Secret the sync script sends; import is off when empty |
| `AUTH_MODE` | `none` (default) or `cloudflare-access` |
| `CF_ACCESS_TEAM_DOMAIN`, `CF_ACCESS_AUD` | Needed for `cloudflare-access` |
| `PORT`, `DATA_DIR` | Listen port (8080) and data folder (`./data`, `/data` in Docker) |
| `HOST_PORT`, `BIND_ADDR` | Docker Compose only: host port (8080) and bind address (`127.0.0.1`) |
| `TZ` | Container time zone for the nightly sync, e.g. `America/New_York` (default UTC) |
| `SYNC_HOUR` | Local hour of the nightly sync and backup (default 4) |
| `BACKUP_DIR`, `BACKUP_KEEP` | Nightly database snapshots: folder (`<DATA_DIR>/backups`) and how many to keep (7) |
| `IMAGE_CACHE_MAX_MB` | Size cap of the artwork cache (default 2048). Least recently viewed images go first |
| `IMAGE_CACHE_DIR` | Artwork cache folder (`<DATA_DIR>/cache/images`). Not backed up: it can always be fetched again |
| `IMAGE_PREFILL` | `0` turns off fetching every game's grid art in the background after a sync (default on) |
| `NOTIFY_URL` | Optional: failure alerts are POSTed here as plain text (e.g. an ntfy topic URL). Treated as a secret, so it may carry a token such as ntfy `?auth=`; it is never logged |

**Exposing it to the internet:** put it behind a login. With `AUTH_MODE=cloudflare-access`, the server checks the Cloudflare Access token on every request, so traffic that skips Access is refused. The exceptions are the health check and the collections import, which needs `SYNC_TOKEN`.

## Development

```sh
npm install
npm run dev        # API on :8080 (restarts on change)
npm run dev:web    # Vite dev server on :5173, forwards /api to :8080
npm test
npm run typecheck
npm run spike      # data check: run on the Steam PC, prints your collections and backlog size
```

## Roadmap

- [x] **M0** Data check: collections parser, owned-games client, store tag lookup
- [x] **M1** Library sync (owned games nightly, store data crawl with rate limiting), dynamic collection evaluation, nightly backups, alerts. *Checking dynamic counts against the Steam client is still open.*
- [x] **M2** Library UI: grid and table, sort, filter, search, game page, on-disk artwork cache
- [x] **M3** Randomizer: pool rules, tag picker, Include-hidden toggle, reel animation, reveal, history, settings
- [x] **M3.5** Seed words for spins, Exclude VR, a reel that stops mid-strip, and the tier list (S, A, B, C, F, Never again)
- [ ] **M4** Achievements, How Long To Beat (optional), polish

Build and deploy plan: [docs/PLAN.md](docs/PLAN.md). Design notes: [docs/DESIGN.md](docs/DESIGN.md).

## License

[MIT](LICENSE). Not affiliated with Valve. Steam and the Steam logo are trademarks of Valve Corporation.
