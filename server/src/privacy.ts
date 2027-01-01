import { DatabaseSync } from "node:sqlite";
import type { Db } from "./db.js";
import { getPlayerAchievements, SteamApiError } from "./steam/api.js";
import { sleep } from "./sync/store.js";

/**
 * What friends don't see of someone's library: games in their Steam Hidden collection, games
 * they marked private in Steam, and games they hid here.
 *
 * Steam lists a private game to the account its API key belongs to, with nothing to say it's
 * private, so the owner's library contains them. Asking for the game's achievements does
 * tell: Steam refuses with 403 for that game alone. The owner's games stay out of friends'
 * view until that question has been answered. Friends' own libraries are fetched with
 * someone else's key, which should leave private games out to begin with.
 */

/** Ask about each game again after this long; ones Steam couldn't answer for are asked every time. */
const RECHECK_AFTER = 7 * 24 * 60 * 60;
/** This many refusals in a row means the whole profile is private, not these games. */
const REFUSALS_IN_A_ROW = 15;
const FAILURES_IN_A_ROW = 10;

const nowSeconds = () => Math.floor(Date.now() / 1000);

export interface PrivacyCheck {
  due: number;
  public: number;
  private: number;
  /** Steam gave no usable answer, so they stay hidden if they were. */
  unknown: number;
}

/** Asks Steam which of the key owner's games are private. Choices made by hand are left alone. */
export async function checkPrivateGames(
  db: Db,
  apiKey: string,
  steamId: string,
  opts: { signal?: AbortSignal; delayMs?: number; now?: number } = {},
): Promise<PrivacyCheck> {
  const now = opts.now ?? nowSeconds();
  const due = db
    .prepare(
      `SELECT o.appid FROM owned_games o LEFT JOIN game_privacy p ON p.steamid = o.steamid AND p.appid = o.appid
       WHERE o.steamid = ? AND (p.appid IS NULL OR (p.source = 'steam' AND p.checked_at < ?) OR p.source = 'unknown')
       ORDER BY p.appid IS NOT NULL, o.last_played DESC, o.appid`,
    )
    .all(steamId, now - RECHECK_AFTER) as { appid: number }[];
  const save = db.prepare(
    `INSERT INTO game_privacy (steamid, appid, hidden, source, checked_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (steamid, appid) DO UPDATE SET hidden = excluded.hidden, source = excluded.source, checked_at = excluded.checked_at
       WHERE game_privacy.source <> 'manual' AND (excluded.source <> 'unknown' OR game_privacy.source = 'unknown')`,
  );
  const result: PrivacyCheck = { due: due.length, public: 0, private: 0, unknown: 0 };
  /** Refusals wait here until another game answers, which shows the profile itself is public. */
  let refused: number[] = [];
  const settle = () => {
    for (const appid of refused) save.run(steamId, appid, 1, "steam", now);
    result.private += refused.length;
    refused = [];
  };
  let failures = 0;
  for (const [i, { appid }] of due.entries()) {
    if (i > 0) await sleep(opts.delayMs ?? 1000, opts.signal);
    opts.signal?.throwIfAborted();
    try {
      await getPlayerAchievements(apiKey, steamId, appid, opts.signal);
      settle();
      save.run(steamId, appid, 0, "steam", now);
      result.public++;
      failures = 0;
    } catch (err) {
      if (opts.signal?.aborted) throw err;
      if (err instanceof SteamApiError && err.status === 403) {
        refused.push(appid);
        failures = 0;
        if (refused.length >= REFUSALS_IN_A_ROW) {
          throw new Error("private games: Steam refused every game. Set the Steam profile's Game details to Public");
        }
        continue;
      }
      save.run(steamId, appid, 1, "unknown", now);
      result.unknown++;
      if (++failures >= FAILURES_IN_A_ROW) {
        throw new Error(`private games: ${failures} games failed in a row (${err instanceof Error ? err.message : String(err)})`);
      }
    }
  }
  settle();
  return result;
}

export type HiddenReason = "collection" | "steam" | "unknown" | "unchecked" | "manual";

/** Every game friends can't see, and why. `keyOwner`: the account the API key belongs to. */
export function hiddenFromFriends(db: Db, steamId: string, keyOwner: string): { appid: number; name: string; reason: HiddenReason }[] {
  return db
    .prepare(
      `SELECT o.appid, a.name, CASE
           WHEN h.value IS NOT NULL THEN 'collection'
           WHEN p.hidden = 1 THEN p.source
           ELSE 'unchecked' END AS reason
       FROM owned_games o JOIN apps a ON a.appid = o.appid
       LEFT JOIN game_privacy p ON p.steamid = o.steamid AND p.appid = o.appid
       LEFT JOIN (SELECT DISTINCT j.value FROM collections c, json_each(c.added_json) j
                  WHERE c.steamid = ?1 AND c.id = 'hidden' AND j.value NOT IN (SELECT value FROM json_each(c.removed_json))) h ON h.value = o.appid
       WHERE o.steamid = ?1 AND (h.value IS NOT NULL OR p.hidden = 1 OR (p.appid IS NULL AND ?1 = ?2))
       ORDER BY a.name COLLATE NOCASE`,
    )
    .all(steamId, keyOwner) as { appid: number; name: string; reason: HiddenReason }[];
}

/** Hides a game from friends, or shows it, whatever Steam says. The Hidden collection still counts. */
export function setGameHidden(db: Db, steamId: string, appid: number, hidden: boolean): boolean {
  if (!db.prepare("SELECT 1 FROM owned_games WHERE steamid = ? AND appid = ?").get(steamId, appid)) return false;
  db.prepare(
    `INSERT INTO game_privacy (steamid, appid, hidden, source, checked_at) VALUES (?, ?, ?, 'manual', ?)
     ON CONFLICT (steamid, appid) DO UPDATE SET hidden = excluded.hidden, source = 'manual', checked_at = excluded.checked_at`,
  ).run(steamId, appid, hidden ? 1 : 0, nowSeconds());
  return true;
}

/**
 * The database as friends may see it: a second, read-only connection where views with the
 * tables' own names leave the hidden games out. Pages read it with the same queries as
 * everyone else's, so none of them can forget to filter, or write.
 */
export function openFriendsView(file: string, keyOwner: string): Db {
  if (!/^\d*$/.test(keyOwner)) throw new Error("Bad Steam ID");
  const db = new DatabaseSync(file, { readOnly: true });
  db.exec(`
    CREATE TEMP VIEW hidden_games AS
      SELECT steamid, appid FROM main.game_privacy WHERE hidden = 1
      UNION
      SELECT c.steamid, j.value FROM main.collections c, json_each(c.added_json) j
        WHERE c.id = 'hidden' AND j.value NOT IN (SELECT value FROM json_each(c.removed_json))
      UNION
      SELECT o.steamid, o.appid FROM main.owned_games o
        WHERE o.steamid = '${keyOwner}'
          AND NOT EXISTS (SELECT 1 FROM main.game_privacy p WHERE p.steamid = o.steamid AND p.appid = o.appid);
    CREATE TEMP VIEW collections AS SELECT * FROM main.collections WHERE id <> 'hidden';
  `);
  for (const table of ["owned_games", "tiers", "achievements", "play_log", "picks"]) {
    db.exec(`CREATE TEMP VIEW ${table} AS SELECT * FROM main.${table} WHERE (steamid, appid) NOT IN (SELECT steamid, appid FROM hidden_games)`);
  }
  return db;
}
