import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb, replaceCollections, type Db } from "../src/db.js";
import { storeOwnedGames } from "../src/sync/owned.js";
import { activeMarks, buildPool, clearMark, getSettings, history, saveSettings, setOutcome, spin } from "../src/randomizer.js";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";

const STEAM_ID = "76561197960278073";
const DAY = 86400;
const NOW = 1_800_000_000;

/**
 * Games 1-12:
 *   1-8 unplayed games; 9 played 1 min; 10 played 300 min; 11 unplayed DLC; 12 unplayed, delisted (no type).
 * Tags: odd appids have 1667 (Horror), 1-4 have 1625 (Platformer).
 * Collections: Hidden {2}, "Completed Games" {3}, "next games" {4, 5}, "Beat 'em ups" {6},
 *   dynamic "Scary" (tag 1667).
 */
function fixture(): Db {
  const db = openDb(":memory:");
  const playtime: Record<number, number> = { 9: 1, 10: 300 };
  storeOwnedGames(
    db,
    STEAM_ID,
    Array.from({ length: 12 }, (_, i) => i + 1).map((appid) => ({ appid, name: `Game ${appid}`, playtime_forever: playtime[appid] ?? 0 })),
  );
  const set = db.prepare("UPDATE apps SET type = ?, tag_ids_json = ?, items_fetched_at = 1 WHERE appid = ?");
  for (let id = 1; id <= 12; id++) {
    const tags = [...(id % 2 ? [1667] : []), ...(id <= 4 ? [1625] : [])];
    set.run(id === 11 ? "dlc" : id === 12 ? null : "game", JSON.stringify(tags), id);
  }
  db.prepare("INSERT INTO tags (tagid, name) VALUES (1667, 'Horror'), (1625, 'Platformer')").run();
  const groups = (tag: number) => ({ filterGroups: [0, 1, 2, 3, 4].map((i) => ({ rgOptions: i === 4 ? [tag] : [], bAcceptUnion: false })) });
  replaceCollections(db, STEAM_ID, [
    { id: "hidden", name: "Hidden", kind: "manual", added: [2], removed: [], filterSpec: null, builtin: true },
    { id: "uc-done", name: "Completed Games", kind: "manual", added: [3], removed: [], filterSpec: null, builtin: false },
    { id: "uc-next", name: "next games", kind: "manual", added: [4, 5], removed: [], filterSpec: null, builtin: false },
    { id: "uc-beat", name: "Beat 'em ups", kind: "manual", added: [6], removed: [], filterSpec: null, builtin: false },
    { id: "uc-scary", name: "Scary", kind: "dynamic", added: [], removed: [], filterSpec: groups(1667), builtin: false },
  ]);
  return db;
}

const ids = (db: Db, f = {}, now = NOW) =>
  buildPool(db, STEAM_ID, f, now)
    .games.map((g) => g.appid)
    .sort((a, b) => a - b);

test("pool: unplayed games, minus Hidden and finished collections, DLC out, delisted in", () => {
  const db = fixture();
  assert.deepEqual(getSettings(db, STEAM_ID).excludedCollectionIds.sort(), ["hidden", "uc-done"]);
  assert.deepEqual(ids(db), [1, 4, 5, 6, 7, 8, 12]);
});

test("pool: include hidden, playtime threshold, collection and tag filters", () => {
  const db = fixture();
  assert.deepEqual(ids(db, { includeHidden: true }), [1, 2, 4, 5, 6, 7, 8, 12]);
  assert.deepEqual(ids(db, { collection: "uc-next" }), [4, 5]);
  assert.deepEqual(ids(db, { collection: "uc-scary" }), [1, 5, 7]);
  assert.deepEqual(ids(db, { tags: [1667] }), [1, 5, 7]);
  assert.deepEqual(ids(db, { tags: [1667, 1625], tagMode: "any" }), [1, 4, 5, 7]);
  assert.deepEqual(ids(db, { tags: [1667, 1625], tagMode: "all" }), [1]);
  assert.deepEqual(ids(db, { collection: "no-such" }), []);
  saveSettings(db, STEAM_ID, { playtimeThresholdMinutes: 5 });
  assert.deepEqual(ids(db), [1, 4, 5, 6, 7, 8, 9, 12]);
});

test("pool: tag counts describe the pool before the tag filter", () => {
  const pool = buildPool(fixture(), STEAM_ID, { tags: [1625] }, NOW);
  assert.equal(pool.tagCounts.get(1667), 3);
  assert.equal(pool.tagCounts.get(1625), 2);
  assert.deepEqual(pool.games.map((g) => g.appid).sort(), [1, 4]);
});

test("settings: a saved exclusion list replaces the default, and null restores it", () => {
  const db = fixture();
  saveSettings(db, STEAM_ID, { excludedCollectionIds: ["uc-next"] });
  assert.equal(getSettings(db, STEAM_ID).excludedCustomized, true);
  assert.deepEqual(ids(db), [1, 2, 3, 6, 7, 8, 12]);
  saveSettings(db, STEAM_ID, { excludedCollectionIds: null });
  assert.equal(getSettings(db, STEAM_ID).excludedCustomized, false);
  assert.deepEqual(ids(db), [1, 4, 5, 6, 7, 8, 12]);
  assert.throws(() => saveSettings(db, STEAM_ID, { notTonightDays: 0 }), /notTonightDays/);
  assert.throws(() => saveSettings(db, STEAM_ID, { playtimeThresholdMinutes: -1 }), /playtimeThresholdMinutes/);
});

test("spin: 1,000 spins never offer an excluded game, and reach every eligible one", () => {
  const db = fixture();
  const eligible = new Set(ids(db));
  const seen = new Set<number>();
  for (let i = 0; i < 1000; i++) {
    const r = spin(db, STEAM_ID, {}, NOW)!;
    assert.ok(eligible.has(r.game.appid), `offered ${r.game.appid}`);
    seen.add(r.game.appid);
  }
  assert.deepEqual([...seen].sort((a, b) => a - b), [...eligible]);
});

test("spin: the reel ends on the pick, uses only pool games, and the pick is recorded", () => {
  const db = fixture();
  const r = spin(db, STEAM_ID, { tags: [1667] }, NOW)!;
  assert.equal(r.reel.length, 32);
  assert.equal(r.reel.at(-1)!.appid, r.game.appid);
  for (const g of r.reel) assert.ok([1, 5, 7].includes(g.appid));
  assert.equal(r.poolSize, 3);
  const [h] = history(db, STEAM_ID);
  assert.equal(h.id, r.pickId);
  assert.equal(h.appid, r.game.appid);
  assert.equal(h.outcome, null);
  assert.deepEqual(h.filters, { tags: [1667], tagMode: "any" });
  assert.equal(spin(db, STEAM_ID, { collection: "no-such" }, NOW), null);
});

test("outcomes: Not tonight expires, Never lasts until undone, and changing an outcome moves the mark", () => {
  const db = fixture();
  saveSettings(db, STEAM_ID, { notTonightDays: 3 });
  const pickOf = (appid: number) =>
    Number(db.prepare("INSERT INTO picks (steamid, appid, picked_at) VALUES (?, ?, ?)").run(STEAM_ID, appid, NOW).lastInsertRowid);

  const a = pickOf(1);
  setOutcome(db, STEAM_ID, a, "not_tonight", NOW);
  assert.ok(!ids(db, {}, NOW + 2 * DAY).includes(1));
  assert.ok(ids(db, {}, NOW + 3 * DAY + 1).includes(1), "back after notTonightDays");

  const b = pickOf(4);
  setOutcome(db, STEAM_ID, b, "never", NOW);
  assert.ok(!ids(db, {}, NOW + 400 * DAY).includes(4));
  assert.deepEqual(activeMarks(db, STEAM_ID, NOW).map((m) => [m.appid, m.kind]), [
    [4, "never"],
    [1, "not_tonight"],
  ]);

  // A later Not tonight for the same game doesn't weaken Never...
  setOutcome(db, STEAM_ID, pickOf(4), "not_tonight", NOW);
  assert.ok(!ids(db, {}, NOW + 400 * DAY).includes(4));
  // ...but changing the Never pick itself to Play removes its mark.
  setOutcome(db, STEAM_ID, b, "play", NOW);
  assert.equal(history(db, STEAM_ID).find((h) => h.id === b)!.outcome, "play");

  assert.ok(clearMark(db, STEAM_ID, 1));
  assert.ok(!clearMark(db, STEAM_ID, 1));
  assert.equal(setOutcome(db, STEAM_ID, 99999, "play", NOW), false);
});

test("routes: settings, pool, spin, outcome, history and marks", async () => {
  const db = fixture();
  const app = await buildApp(loadConfig({ STEAM_ID, DATA_DIR: "." }), db, { webRoot: "does-not-exist" });
  const call = (method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: object) =>
    app.inject({ method, url, ...(payload ? { payload } : {}) });

  const pool = (await call("GET", "/api/pool?tags=1667,abc&tagMode=all")).json();
  assert.equal(pool.count, 3);
  assert.deepEqual(pool.tags[0], { id: 1667, name: "Horror", count: 3 });

  const s = await call("POST", "/api/spin", { tags: [1667] });
  assert.equal(s.statusCode, 200);
  const { pickId } = s.json();
  assert.equal((await call("POST", `/api/picks/${pickId}/outcome`, { outcome: "never" })).statusCode, 200);
  assert.equal((await call("POST", `/api/picks/${pickId}/outcome`, { outcome: "nope" })).statusCode, 400);
  assert.equal((await call("GET", "/api/pool?tags=1667")).json().count, 2);
  const marks = (await call("GET", "/api/marks")).json().marks;
  assert.equal(marks.length, 1);
  assert.equal((await call("DELETE", `/api/marks/${marks[0].appid}`)).statusCode, 200);
  assert.equal((await call("GET", "/api/picks")).json().picks[0].outcome, "never");

  assert.equal((await call("PUT", "/api/randomizer/settings", { notTonightDays: 0 })).statusCode, 400);
  const saved = (await call("PUT", "/api/randomizer/settings", { playtimeThresholdMinutes: 5 })).json();
  assert.equal(saved.playtimeThresholdMinutes, 5);
  assert.equal((await call("POST", "/api/spin", { collection: "no-such" })).statusCode, 409);
});
