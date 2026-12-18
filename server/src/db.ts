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
 * can hold several people's libraries later without a schema change.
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

export interface CollectionSummary {
  id: string;
  name: string;
  kind: string;
  /** Games in a manual collection; null for a dynamic one until it can be evaluated (M1). */
  count: number | null;
  importedAt: number;
}

export function listCollections(db: Db, steamId: string): CollectionSummary[] {
  const rows = db
    .prepare(
      `SELECT id, name, kind, added_json, removed_json, imported_at
       FROM collections WHERE steamid = ? ORDER BY name COLLATE NOCASE`,
    )
    .all(steamId) as {
    id: string;
    name: string;
    kind: string;
    added_json: string;
    removed_json: string;
    imported_at: number;
  }[];
  return rows.map((r) => {
    let count: number | null = null;
    if (r.kind !== "dynamic") {
      const removed = new Set(JSON.parse(r.removed_json) as number[]);
      count = new Set((JSON.parse(r.added_json) as number[]).filter((id) => !removed.has(id))).size;
    }
    return { id: r.id, name: r.name, kind: r.kind, count, importedAt: r.imported_at };
  });
}
