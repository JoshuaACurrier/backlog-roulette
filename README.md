# Backlog Roulette

A self-hosted Steam library browser and backlog randomizer. It knows your **Steam collections**, so it never offers a game you filed under *Completed* or *Never Play*. Spin the reel, get one unplayed game, and start working through the backlog.

> **Status: v1.2.** A personal project that runs every day on a home server. Everything on the roadmap is built and deployed. The latest release is [v1.2.0](https://github.com/JoshuaACurrier/backlog-roulette/releases/tag/v1.2.0) (31 December 2026), which adds time to beat, co-op details and user reviews. Release notes are on the [releases page](https://github.com/JoshuaACurrier/backlog-roulette/releases).

> **Vibe coded.** Almost all of the code, tests and docs were written by an AI coding agent ([Claude Code](https://claude.com/claude-code)), working from plain-language requests. The owner decided what to build, tried every feature in a browser and approved each release. Every change passed the type checker, the test suite (118 tests) and a real-library check before it shipped, but no human reviewed the code line by line. Read it before you trust it with anything that matters, and see [How it was built](#how-it-was-built).

## Features

- **Your whole Steam library** as a searchable grid or table, filtered by collection, tags, time to beat, co-op or Steam Deck rating, and sorted by name, playtime, time to beat, Steam user reviews, last played or release date. **Spin from these** takes the same filters to the randomizer. Artwork anywhere in the app opens that game's page.
- **Game pages:** artwork, developer and publisher, description, tags, playtime, a screenshot viewer with side arrows (and arrow keys or swipe), and your **achievements**: progress, unlock dates, how rare each one is, and the locked ones ordered from the most commonly earned. Hidden achievements stay hidden until you reveal them.
- **Time to beat and co-op** (optional, from [IGDB](https://www.igdb.com)): how long a rushed, normal or 100% playthrough takes and how many people that's based on, and what kind of co-op a game has, for how many players. Game pages link to searches on HowLongToBeat and Co-Optimus for more.
- **The randomizer.**
  - It picks from games you've never launched, minus the collections that mean "done" or "no thanks". Those are detected by name and can be edited.
  - Hidden games are left out unless you turn them on. **Exclude VR** leaves out games that need a headset; games where VR is optional stay in. A **Steam Deck** filter keeps only Deck Verified games, or Verified and Playable ones.
  - Set a **time limit** ("up to 10 hours"), with the choice to keep games nobody has timed yet, or ask for **co-op**: any, online, local or LAN, and how many of you there are.
  - Your filters are remembered in that browser until you change or clear them.
  - Narrow it by tag ("a random Adventure game") or by collection ("next games").
  - **Seed word:** type a word and it decides the spin instead of chance. The same word on the same pool always lands on the same game, and the reveal shows the hash and roll it came from.
  - Two ways to spin. The **reel** runs past the pick and stops at a random point inside it. The **three-reel slot** lands on a genre, then a decade, then a game from both. Either way the game is picked first, so the style changes the show, not the odds.
  - Reel ticks, a win chime and confetti, each with its own on/off switch. Confetti stays off when your system asks for reduced motion.
  - **Lean on my tier list:** favours backlog games that share tags with the games you rank high, and plays down ones like your F tier. It leans rather than decides (the closest match is about four times as likely as an average game), and the reveal says why.
  - **Give it another shot:** spin from games you played for one to three hours and then left alone for a year, instead of unplayed ones.
  - **Bracket night:** draws 16 games from the same filters and plays them off two at a time, "which would you rather play tonight?", down to one. The winner gets the usual reveal and goes into the history.
  - Then choose **Play** (launches in Steam), **Reroll**, **Not tonight** or **Never**. Every pick is kept in a history, which you can clear; Never and Not tonight marks survive a clear.
- **Tier list.** Rank games into S, A, B, C, D, F and Never again by dragging them from a searchable tray to the exact spot you want, or by clicking a game and choosing its tier, which also works on a phone. Each row shows the top of its tier, and a "+N" tile opens the whole tier, where you can drag to reorder. Never again games are never offered by the randomizer. Every game page has the same tier buttons. **Quick rank** places unranked games for you by asking which of two games is better: about seven questions per game for a hundred ranked, with one more about the tier when it lands between two. **Share image** makes a PNG of the board (the top 10 of each tier, or everything) to download, copy or share.
- **Steam collections, including dynamic ones**, synced from your PC by a small script.
- **Stats.** What you buy vs. what you play (each genre's share of your unplayed pile against its share of your hours), your library by release year, games worth another shot, your backlog over time, hours per month, what you did with your spins, and each genre's tier mix. Every chart has a table view.
- **Wrapped.** A recap of a year or a month as a set of full-screen cards you tap or swipe through: games played, hours logged, the oldest game you played, achievements unlocked with the rarest one, the games you ranked, your spins, how the backlog moved, and your player type. It ends with a summary image to download or share. Steam keeps no history, so each card says what it's based on: hours per day exist only from the day the snapshot started, and achievements are fetched in the background for every game you played this year and last.
- **Daily snapshot.** Each nightly sync records your library totals and the minutes each game gained that day, which feed the Stats page's trend charts. Steam only reports totals, so this history starts the day it's switched on.
- **Clear setup messages** when something is missing: no Steam key, a private profile, the first sync still running, no collections imported yet.
- **Pages for friends.** Give friends their own backlog on your server, at `/their-name/`. You add them on the People page by Steam ID, profile address or custom name; they use your Steam and IGDB keys, so they have nothing to set up beyond a public **Game details** setting. Everyone can look at each other's library, tier list, stats and Wrapped, and only the page's owner (and you) can change it. Games that are hidden or private in Steam, or that you hide yourself, stay out of friends' view.
- **Self-hosted, single container, SQLite.** Nightly backups, optional failure alerts, and an optional [Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/policies/access/) login.

## How it gets your data

| What | Where from |
|---|---|
| Owned games, playtime | Steam Web API `IPlayerService/GetOwnedGames` (your API key) |
| Store info, tags | Steam store APIs (cached in SQLite, refreshed monthly) |
| Artwork, screenshots, achievement icons | Steam CDN, cached on disk by the server (size-capped) |
| Achievements | Steam Web API `ISteamUserStats` (your API key), fetched when you open a game and kept for a day |
| Time to beat, co-op player counts and details | IGDB API (a free Twitch application), stored in SQLite and refreshed monthly. Which games have co-op comes from Steam |
| Collections | Steam stores these **only on your PC**, so `scripts/sync-collections.ps1` uploads them |

It does not use SteamDB, which has no public API.

## Requirements

- A Steam Web API key: <https://steamcommunity.com/dev/apikey>
- Your SteamID64, and your Steam profile's **Game details** set to **Public**
- Optional, for time to beat and co-op details: a free application in the [Twitch developer console](https://dev.twitch.tv/console) (IGDB belongs to Twitch). Any name, `http://localhost` as the redirect URL, client type Confidential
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
| `STEAM_ID` | SteamID64 of the owner (you), the account the API key belongs to |
| `SYNC_TOKEN` | Secret the sync script sends; import is off when empty |
| `IGDB_CLIENT_ID`, `IGDB_CLIENT_SECRET` | Optional: Twitch application credentials for IGDB. Without them there is no time to beat, and co-op shows only what Steam says |
| `AUTH_MODE` | `none` (default) or `cloudflare-access` |
| `CF_ACCESS_TEAM_DOMAIN`, `CF_ACCESS_AUD` | Needed for `cloudflare-access` |
| `ADMIN_EMAIL` | The address you sign in to Cloudflare Access with. Makes you the admin; needed before you can add friends |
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

## Adding friends

Friends need the `cloudflare-access` login. With `AUTH_MODE=none` the server can't tell people apart, so everyone who reaches it can change every page.

1. Set `ADMIN_EMAIL` to the address you sign in with, and restart.
2. Open **People** in the menu. Your own page starts as `/owner/`; press Edit to rename it.
3. Look up your friend's Steam account, then give them a page name and the email address they'll sign in with.
4. Add the same address to your Cloudflare Access policy. The server can't do this for you.
5. Their games arrive in about a minute, and store details over the next while. If Steam isn't sharing their games, they need to set **Game details** to **Public**.

Friends add their Steam collections by uploading a file from their Settings page. The sync script is for the owner's collections.

**Private games:** Steam's list of your own games includes ones you marked private. Once you have a friend on the server, it asks Steam about each of your games, about one a second, and friends see a game only after Steam has said it isn't private. Settings lists what's hidden, and each game's page has a switch. A game you make private later can stay visible for up to a week, so hide it on its page if it can't wait.

## Development

```sh
npm install
npm run dev        # API on :8080 (restarts on change)
npm run dev:web    # Vite dev server on :5173, forwards /api to :8080
npm test
npm run typecheck
npm run spike      # data check: run on the Steam PC, prints your collections and backlog size
```

## How it was built

The project was built in milestones over a few sessions of conversation with Claude Code:

- **M0** Data check: collections parser, owned-games client, store tag lookup
- **M1** Library sync (owned games nightly, store data crawl with rate limiting), dynamic collection evaluation, nightly backups, alerts
- **M2** Library UI: grid and table, sort, filter, search, game pages, on-disk artwork cache
- **M3** Randomizer: pool rules, tag picker, Include hidden, reel animation, reveal, history, settings
- **M3.5** Seed words, Exclude VR, a reel that stops mid-strip, the tier list, artwork links, the screenshot viewer
- **M4** Achievements, reordering within a tier, setup messages
- **v0.7** Daily snapshot, Steam Deck filter, reel sound and confetti, three-reel slot
- **v0.8** Taste-weighted spins, bracket night, Quick rank (this or that)
- **v0.9** Shareable tier list image, Stats page, give-it-another-shot spins
- **v1.0** Wrapped, and background achievement fetching for it. Released 18 December 2026.
- **v1.1** A D tier between C and F
- **v1.2** Time to beat and co-op details from IGDB, with spin filters for both; Steam user reviews; library sorting by time to beat and reviews; the same tidier, remembered filters on the library and spin pages, and "Spin from these". Released 31 December 2026.
- **v1.3** Pages for friends, with a People page for the admin, view-only visits, and hidden and private games kept out of friends' view

A second Claude Code session on the home server handled deployment. The owner approved each release in that session, and it took a data snapshot before every schema change, then checked health, logins and logs afterwards. v1.0 went out the same way: backup, rollback image, deploy, then every check passed. The plan the two sessions agreed is in [docs/PLAN.md](docs/PLAN.md), and the design notes are in [docs/DESIGN.md](docs/DESIGN.md).

Pull requests are welcome, but this is a personal project, built when the owner wants something new.

## License

[MIT](LICENSE): use it, change it and share it freely; it comes with no warranty. Not affiliated with Valve or IGDB. Steam and the Steam logo are trademarks of Valve Corporation.
