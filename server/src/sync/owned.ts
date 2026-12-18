import type { Db } from "../db.js";
import { getOwnedGames, type OwnedGame } from "../steam/api.js";

export interface OwnedSyncResult {
  owned: number;
  added: number;
  removed: number;
}

/**
 * Stores the account's owned games and playtime. Games Steam no longer lists are removed,
 * but only after a non-empty answer: an empty list is far more likely to be a privacy
 * setting or a Steam hiccup than a library that vanished overnight.
 */
export function storeOwnedGames(db: Db, steamId: string, games: OwnedGame[], now = Math.floor(Date.now() / 1000)): OwnedSyncResult {
  const before = new Set(
    (db.prepare("SELECT appid FROM owned_games WHERE steamid = ?").all(steamId) as { appid: number }[]).map((r) => r.appid),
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
  let added = 0;
  let removed = 0;
  db.exec("BEGIN");
  try {
    for (const g of games) {
      upsertApp.run(g.appid, g.name || `App ${g.appid}`);
      upsertOwned.run(steamId, g.appid, g.playtime_forever ?? 0, g.rtime_last_played || null, now);
      if (!before.has(g.appid)) added++;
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
  return { owned: games.length > 0 ? games.length : before.size, added, removed };
}

export async function syncOwnedGames(db: Db, apiKey: string, steamId: string, signal?: AbortSignal): Promise<OwnedSyncResult> {
  const games = await getOwnedGames(apiKey, steamId, signal);
  signal?.throwIfAborted();
  return storeOwnedGames(db, steamId, games);
}
