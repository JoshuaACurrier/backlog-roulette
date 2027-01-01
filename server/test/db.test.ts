import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openDb, replaceCollections, SCHEMA_VERSION, schemaVersion } from "../src/db.js";
import { listCollections } from "../src/library.js";

const STEAM_ID = "76561197960278073";

function tempDbFile(): string {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), "br-db-")), "backlog.db");
}

test("a new database is migrated to the latest schema version", () => {
  const db = openDb(":memory:");
  assert.equal(schemaVersion(db), SCHEMA_VERSION);
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[];
  for (const t of ["apps", "owned_games", "collections", "picks", "exclusions", "settings"]) {
    assert.ok(tables.some((r) => r.name === t), `missing table ${t}`);
  }
});

test("a v0.1 database (tables present, user_version 0) migrates and keeps its data", () => {
  const file = tempDbFile();
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE collections (
    steamid TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL,
    added_json TEXT NOT NULL, removed_json TEXT NOT NULL, filter_json TEXT, imported_at INTEGER NOT NULL,
    PRIMARY KEY (steamid, id))`);
  old.exec(`INSERT INTO collections VALUES ('${STEAM_ID}', 'favorite', 'Favorites', 'manual', '[1,2]', '[]', NULL, 1)`);
  old.close();

  const db = openDb(file);
  assert.equal(schemaVersion(db), SCHEMA_VERSION);
  assert.equal(listCollections(db, STEAM_ID)[0].count, 2);
  db.close();

  // Reopening is a no-op.
  const again = openDb(file);
  assert.equal(schemaVersion(again), SCHEMA_VERSION);
  again.close();
});

test("a database from a newer build is refused rather than downgraded", () => {
  const file = tempDbFile();
  const newer = new DatabaseSync(file);
  newer.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
  newer.close();
  assert.throws(() => openDb(file), /newer than this build supports/);
});

test("collection counts leave out removed games, and dynamic ones have no count yet", () => {
  const db = openDb(":memory:");
  replaceCollections(db, STEAM_ID, [
    { id: "uc-a", name: "Manual", kind: "manual", added: [1, 2, 3], removed: [2], filterSpec: null, builtin: false },
    { id: "uc-b", name: "Tagged", kind: "dynamic", added: [9], removed: [], filterSpec: { filterGroups: [] }, builtin: false },
  ]);
  const byId = Object.fromEntries(listCollections(db, STEAM_ID).map((c) => [c.id, c.count]));
  assert.deepEqual(byId, { "uc-a": 2, "uc-b": null });
});

test("migration 6 orders existing tiers newest first, as they were shown", () => {
  const file = tempDbFile();
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE apps (appid INTEGER PRIMARY KEY, items_json TEXT, items_fetched_at INTEGER);
    CREATE TABLE tiers (steamid TEXT NOT NULL, appid INTEGER NOT NULL, tier TEXT NOT NULL, placed_at INTEGER NOT NULL,
    PRIMARY KEY (steamid, appid));
    INSERT INTO tiers VALUES ('${STEAM_ID}', 1, 's', 100), ('${STEAM_ID}', 2, 's', 300), ('${STEAM_ID}', 3, 's', 200),
      ('${STEAM_ID}', 4, 's', 200), ('${STEAM_ID}', 5, 'a', 50);
    PRAGMA user_version = 5;`);
  old.close();
  const db = openDb(file);
  const rows = db.prepare("SELECT appid, position FROM tiers ORDER BY tier DESC, position").all() as { appid: number; position: number }[];
  assert.deepEqual(
    rows.map((r) => [r.appid, r.position]),
    [
      [2, 0],
      [3, 1],
      [4, 2],
      [1, 3],
      [5, 0],
    ],
  );
  db.close();
});

test("migration 7 reads Deck ratings already stored and marks store data without them for a refetch", () => {
  const file = tempDbFile();
  let db = openDb(file);
  db.prepare("INSERT INTO apps (appid, name, items_json, items_fetched_at) VALUES (?, ?, ?, ?)").run(
    1,
    "Old",
    JSON.stringify({ appid: 1, release: {} }),
    500,
  );
  db.prepare("INSERT INTO apps (appid, name, items_json, items_fetched_at) VALUES (?, ?, ?, ?)").run(
    2,
    "New",
    JSON.stringify({ appid: 2, platforms: { steam_deck_compat_category: 2 } }),
    500,
  );
  db.prepare("INSERT INTO apps (appid, name) VALUES (3, 'Never fetched')").run();
  db.exec("DROP TABLE users; DROP TABLE game_privacy; ALTER TABLE apps DROP COLUMN deck_compat; DROP TABLE daily_stats; DROP TABLE play_log; DROP TABLE igdb; PRAGMA user_version = 6;");
  db.close();

  db = openDb(file);
  assert.equal(schemaVersion(db), SCHEMA_VERSION);
  const rows = db.prepare("SELECT appid, deck_compat, items_fetched_at FROM apps ORDER BY appid").all();
  assert.deepEqual(
    rows.map((r) => ({ ...r })),
    [
      { appid: 1, deck_compat: null, items_fetched_at: 1 },
      { appid: 2, deck_compat: 2, items_fetched_at: 1 }, // by migration 9: no reviews yet
      { appid: 3, deck_compat: null, items_fetched_at: null },
    ],
  );
  db.close();
});

test("migration 9 marks store data without reviews for a refetch, and nothing else", () => {
  const file = tempDbFile();
  let db = openDb(file);
  const add = db.prepare("INSERT INTO apps (appid, name, items_json, items_fetched_at) VALUES (?, 'x', ?, ?)");
  add.run(1, JSON.stringify({ appid: 1 }), 500);
  add.run(2, JSON.stringify({ appid: 2, reviews: { summary_filtered: { review_count: 1 } } }), 500);
  add.run(3, null, 500); // delisted
  add.run(4, null, null);
  db.exec("DROP TABLE users; DROP TABLE game_privacy; PRAGMA user_version = 8;");
  db.close();
  db = openDb(file);
  const rows = db.prepare("SELECT items_fetched_at AS t FROM apps ORDER BY appid").all() as { t: number | null }[];
  assert.deepEqual(rows.map((r) => r.t), [1, 500, 500, null]);
  db.close();
});
