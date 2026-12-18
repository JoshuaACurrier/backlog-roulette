import type { Db } from "../db.js";
import { getOwnedGames, type OwnedGame } from "../steam/api.js";
import { activityDay } from "../stats.js";

export interface OwnedSyncResult {
  owned: number;
  added: number;
  removed: number;
  /** Minutes played since the last sync, across all games. */
  played: number;
}

/**
 * Stores the account's owned games and playtime. Games Steam no longer lists are removed,
 * but only after a non-empty answer: an empty list is far more likely to be a privacy
 * setting or a Steam hiccup than a library that vanished overnight.
 *
 * Playtime gained since the last sync goes into play_log, on the day the game was last
 * played (a game played on several days between syncs counts it all on the last one).
 * New games aren't logged: their playtime may be years old.
 */
export function storeOwnedGames(db: Db, steamId: string, games: OwnedGame[], now = Math.floor(Date.now() / 1000)): OwnedSyncResult {
  const before = new Map(
    (db.prepare("SELECT appid, playtime_minutes FROM owned_games WHERE steamid = ?").all(steamId) as { appid: number; playtime_minutes: number }[]).map(
      (r) => [r.appid, r.playtime_minutes],
    ),
  );
  const upsertApp = db.prepare(
    `INSERT INTO apps (appid, name) VALUES (?, ?)
     ON CONFLICT (appid) DO UPDATE SET name = excluded.name WHERE apps.name <> excluded.name`,
  );
  const upsertOwned = db.prepare(
    `INSERT INTO owned_games (steamid, appid, playtime_minutes, last_played, synced_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (steamid, appid) DO UPDATE SET
       playtime_minutes = excluded.playtime_minutes, last_played = excluded.last_played, synced_at = excluded.synced_at`,
  );
  const logPlay = db.prepare(
    `INSERT INTO play_log (steamid, day, appid, minutes) VALUES (?, ?, ?, ?)
     ON CONFLICT (steamid, day, appid) DO UPDATE SET minutes = minutes + excluded.minutes`,
  );
  let added = 0;
  let removed = 0;
  let played = 0;
  db.exec("BEGIN");
  try {
    for (const g of games) {
      upsertApp.run(g.appid, g.name || `App ${g.appid}`);
      upsertOwned.run(steamId, g.appid, g.playtime_forever ?? 0, g.rtime_last_played || null, now);
      const was = before.get(g.appid);
      if (was === undefined) added++;
      else if ((g.playtime_forever ?? 0) > was) {
        const minutes = (g.playtime_forever ?? 0) - was;
        const at = g.rtime_last_played && g.rtime_last_played <= now ? g.rtime_last_played : now;
        logPlay.run(steamId, activityDay(at), g.appid, minutes);
        played += minutes;
      }
    }
    if (games.length > 0) {
      removed = Number(
        db.prepare("DELETE FROM owned_games WHERE steamid = ? AND synced_at < ?").run(steamId, now).changes,
      );
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  return { owned: games.length > 0 ? games.length : before.size, added, removed, played };
}

export async function syncOwnedGames(db: Db, apiKey: string, steamId: string, signal?: AbortSignal): Promise<OwnedSyncResult> {
  const games = await getOwnedGames(apiKey, steamId, signal);
  signal?.throwIfAborted();
  return storeOwnedGames(db, steamId, games);
}
