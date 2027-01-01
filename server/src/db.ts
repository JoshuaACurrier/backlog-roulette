import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SteamCollection } from "./steam/collections.js";

export type Db = DatabaseSync;

/**
 * Schema migrations, applied in order and tracked in PRAGMA user_version: migration i
 * takes the database to version i + 1. Append new ones; never edit one that has shipped.
 *
 * Store data (apps) is shared; everything personal is keyed by SteamID64, so one server
 * holds several people's libraries.
 */
const MIGRATIONS: string[] = [
  // 1: initial schema. IF NOT EXISTS because v0.1 databases have these tables at version 0.
  `
CREATE TABLE IF NOT EXISTS apps (
  appid            INTEGER PRIMARY KEY,
  name             TEXT NOT NULL,
  type             TEXT,
  store_json       TEXT,
  tag_ids_json     TEXT,
  store_fetched_at INTEGER
);

CREATE TABLE IF NOT EXISTS owned_games (
  steamid          TEXT NOT NULL,
  appid            INTEGER NOT NULL,
  playtime_minutes INTEGER NOT NULL DEFAULT 0,
  last_played      INTEGER,
  synced_at        INTEGER NOT NULL,
  PRIMARY KEY (steamid, appid)
);

CREATE TABLE IF NOT EXISTS collections (
  steamid      TEXT NOT NULL,
  id           TEXT NOT NULL,
  name         TEXT NOT NULL,
  kind         TEXT NOT NULL,
  added_json   TEXT NOT NULL,
  removed_json TEXT NOT NULL,
  filter_json  TEXT,
  imported_at  INTEGER NOT NULL,
  PRIMARY KEY (steamid, id)
);

CREATE TABLE IF NOT EXISTS picks (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  steamid          TEXT NOT NULL,
  appid            INTEGER NOT NULL,
  picked_at        INTEGER NOT NULL,
  outcome          TEXT,
  playtime_at_pick INTEGER
);

CREATE TABLE IF NOT EXISTS exclusions (
  steamid TEXT NOT NULL,
  appid   INTEGER NOT NULL,
  kind    TEXT NOT NULL,
  until   INTEGER,
  PRIMARY KEY (steamid, appid)
);

CREATE TABLE IF NOT EXISTS settings (
  steamid    TEXT NOT NULL,
  key        TEXT NOT NULL,
  value_json TEXT NOT NULL,
  PRIMARY KEY (steamid, key)
);
`,
  // 2: store data from IStoreBrowseService/GetItems (items_*), tag names, background job state.
  // apps.store_json / store_fetched_at now hold the slower appdetails page data.
  `
ALTER TABLE apps ADD COLUMN items_json TEXT;
ALTER TABLE apps ADD COLUMN items_fetched_at INTEGER;
ALTER TABLE apps ADD COLUMN category_ids_json TEXT;

CREATE TABLE tags (
  tagid INTEGER PRIMARY KEY,
  name  TEXT NOT NULL
);

CREATE TABLE jobs (
  name            TEXT PRIMARY KEY,
  last_started_at INTEGER,
  last_ok_at      INTEGER,
  last_error      TEXT,
  failing_since   INTEGER,
  info_json       TEXT
);
`,
  // 3: on-disk image cache index. status 404 rows remember images Steam doesn't have.
  `
CREATE TABLE image_cache (
  key          TEXT PRIMARY KEY,
  appid        INTEGER NOT NULL,
  source       TEXT NOT NULL,
  file         TEXT,
  content_type TEXT,
  bytes        INTEGER NOT NULL DEFAULT 0,
  status       INTEGER NOT NULL,
  fetched_at   INTEGER NOT NULL,
  last_access  INTEGER NOT NULL
);
CREATE INDEX image_cache_lru ON image_cache (last_access);
`,
  // 4: randomizer history: what each spin was filtered by, and when its outcome was chosen.
  `
ALTER TABLE picks ADD COLUMN filters_json TEXT;
ALTER TABLE picks ADD COLUMN outcome_at INTEGER;
CREATE INDEX picks_by_time ON picks (steamid, picked_at);
`,
  // 5: the tier list. One tier per game; placed_at orders a tier newest first.
  `
CREATE TABLE tiers (
  steamid   TEXT NOT NULL,
  appid     INTEGER NOT NULL,
  tier      TEXT NOT NULL,
  placed_at INTEGER NOT NULL,
  PRIMARY KEY (steamid, appid)
);
CREATE INDEX tiers_by_tier ON tiers (steamid, tier, placed_at);
`,
  // 6: hand-ordered tiers (position, starting from the newest-first order shown so far), and
  // achievements fetched on demand and kept for a day.
  `
ALTER TABLE tiers ADD COLUMN position INTEGER NOT NULL DEFAULT 0;
UPDATE tiers SET position = (
  SELECT COUNT(*) FROM tiers t2
  WHERE t2.steamid = tiers.steamid AND t2.tier = tiers.tier
    AND (t2.placed_at > tiers.placed_at OR (t2.placed_at = tiers.placed_at AND t2.appid < tiers.appid))
);
CREATE INDEX tiers_by_position ON tiers (steamid, tier, position);

CREATE TABLE achievements (
  steamid    TEXT NOT NULL,
  appid      INTEGER NOT NULL,
  fetched_at INTEGER NOT NULL,
  data_json  TEXT NOT NULL,
  PRIMARY KEY (steamid, appid)
);
`,
  // 7: Steam Deck compatibility (store items fetched before this lack it, so they're marked
  // stale for the crawl to refetch), and the daily snapshot: one row a day of library totals,
  // and minutes played per game per day, from the difference between owned-games syncs.
  `
ALTER TABLE apps ADD COLUMN deck_compat INTEGER;
UPDATE apps SET deck_compat = json_extract(items_json, '$.platforms.steam_deck_compat_category') WHERE items_json IS NOT NULL;
UPDATE apps SET items_fetched_at = 1
  WHERE items_fetched_at IS NOT NULL AND items_json IS NOT NULL AND json_extract(items_json, '$.platforms') IS NULL;

CREATE TABLE daily_stats (
  steamid       TEXT NOT NULL,
  day           TEXT NOT NULL,
  owned         INTEGER NOT NULL,
  unplayed      INTEGER NOT NULL,
  backlog       INTEGER NOT NULL,
  total_minutes INTEGER NOT NULL,
  recorded_at   INTEGER NOT NULL,
  PRIMARY KEY (steamid, day)
);

CREATE TABLE play_log (
  steamid TEXT NOT NULL,
  day     TEXT NOT NULL,
  appid   INTEGER NOT NULL,
  minutes INTEGER NOT NULL,
  PRIMARY KEY (steamid, day, appid)
);
`,
  // 8: time to beat (seconds) and co-op details from IGDB. A row with no igdb_id: IGDB doesn't have the game.
  `
CREATE TABLE igdb (
  appid       INTEGER PRIMARY KEY,
  igdb_id     INTEGER,
  hastily     INTEGER,
  normally    INTEGER,
  completely  INTEGER,
  submissions INTEGER,
  coop_json   TEXT,
  fetched_at  INTEGER NOT NULL
);
`,
  // 9: user reviews are read from items_json; mark store data fetched without them for a refetch.
  `
UPDATE apps SET items_fetched_at = 1
  WHERE items_fetched_at IS NOT NULL AND items_json IS NOT NULL AND json_extract(items_json, '$.reviews') IS NULL;
`,
  // 10: friends. users: who has a page (the owner's row is added at startup). game_privacy: games
  // friends don't see; source is steam (it said so), unknown (it couldn't say) or manual.
  `
CREATE TABLE users (
  steamid    TEXT PRIMARY KEY,
  username   TEXT NOT NULL UNIQUE,
  name       TEXT NOT NULL,
  email      TEXT UNIQUE,
  added_at   INTEGER NOT NULL,
  synced_at  INTEGER,
  sync_error TEXT
);

CREATE TABLE game_privacy (
  steamid    TEXT NOT NULL,
  appid      INTEGER NOT NULL,
  hidden     INTEGER NOT NULL,
  source     TEXT NOT NULL,
  checked_at INTEGER NOT NULL,
  PRIMARY KEY (steamid, appid)
);
`,
];

export const SCHEMA_VERSION = MIGRATIONS.length;

export function schemaVersion(db: Db): number {
  return (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
}

/** Brings the database up to SCHEMA_VERSION, one transaction per migration. */
function migrate(db: Db): void {
  const current = schemaVersion(db);
  if (current > SCHEMA_VERSION) {
    throw new Error(
      `Database schema is version ${current}, newer than this build supports (${SCHEMA_VERSION}). Run a newer image.`,
    );
  }
  for (let v = current; v < SCHEMA_VERSION; v++) {
    db.exec("BEGIN");
    try {
      db.exec(MIGRATIONS[v]);
      db.exec(`PRAGMA user_version = ${v + 1}`);
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw new Error(`Schema migration to version ${v + 1} failed: ${(err as Error).message}`);
    }
  }
}

/** Opens (and creates) the database and applies pending migrations. Pass ":memory:" for tests. */
export function openDb(file: string): Db {
  if (file !== ":memory:") fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
  migrate(db);
  return db;
}

/** Replaces the stored collections for one account with a fresh import. */
export function replaceCollections(db: Db, steamId: string, collections: SteamCollection[]): void {
  const now = Math.floor(Date.now() / 1000);
  const insert = db.prepare(
    `INSERT INTO collections (steamid, id, name, kind, added_json, removed_json, filter_json, imported_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  db.exec("BEGIN");
  try {
    db.prepare("DELETE FROM collections WHERE steamid = ?").run(steamId);
    for (const c of collections) {
      insert.run(
        steamId,
        c.id,
        c.name,
        c.kind,
        JSON.stringify(c.added),
        JSON.stringify(c.removed),
        c.filterSpec ? JSON.stringify(c.filterSpec) : null,
        now,
      );
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}
