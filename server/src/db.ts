import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SteamCollection } from "./steam/collections.js";

export type Db = DatabaseSync;

/**
 * Store data (apps) is shared; everything personal is keyed by SteamID64, so one server
 * can hold several people's libraries later without a schema change.
 */
const SCHEMA = `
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
`;

/** Opens (and creates) the database. Pass ":memory:" for tests. */
export function openDb(file: string): Db {
  if (file !== ":memory:") fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
  db.exec(SCHEMA);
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

export interface CollectionSummary {
  id: string;
  name: string;
  kind: string;
  count: number;
  importedAt: number;
}

export function listCollections(db: Db, steamId: string): CollectionSummary[] {
  const rows = db
    .prepare(
      `SELECT id, name, kind, added_json, imported_at FROM collections WHERE steamid = ? ORDER BY name COLLATE NOCASE`,
    )
    .all(steamId) as { id: string; name: string; kind: string; added_json: string; imported_at: number }[];
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    kind: r.kind,
    count: (JSON.parse(r.added_json) as number[]).length,
    importedAt: r.imported_at,
  }));
}
