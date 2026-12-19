import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb, replaceCollections, type Db } from "../src/db.js";
import { storeOwnedGames } from "../src/sync/owned.js";
import {
  activeMarks,
  bracket,
  bracketWinner,
  buildPool,
  clearHistory,
  clearMark,
  eraOf,
  genreOf,
  getSettings,
  history,
  normalizeSeed,
  saveSettings,
  seededDraws,
  setOutcome,
  spin,
} from "../src/randomizer.js";
import { clearTier, listTiers, setTier, tierOf } from "../src/tiers.js";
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

test("spin: the reel has the pick near the end, uses only pool games, and the pick is recorded", () => {
  const db = fixture();
  const r = spin(db, STEAM_ID, { tags: [1667] }, NOW)!;
  assert.equal(r.reel.length, 36);
  assert.equal(r.pickIndex, 31);
  assert.equal(r.reel[r.pickIndex].appid, r.game.appid);
  assert.equal(r.seed, undefined);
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

test("pool: exclude VR leaves out VR-only games and keeps VR-optional ones", () => {
  const db = fixture();
  const cats = db.prepare("UPDATE apps SET category_ids_json = ? WHERE appid = ?");
  cats.run(JSON.stringify([2, 54]), 1); // VR only
  cats.run(JSON.stringify([2, 53]), 4); // VR supported
  assert.deepEqual(ids(db, { excludeVr: true }), [4, 5, 6, 7, 8, 12]);
  assert.deepEqual(ids(db), [1, 4, 5, 6, 7, 8, 12]);
});

test("seed: same phrase and pool give the same game and reel; phrases spread over the pool", () => {
  const db = fixture();
  const a = spin(db, STEAM_ID, { seed: "Banana" }, NOW)!;
  const b = spin(db, STEAM_ID, { seed: "  banana " }, NOW)!;
  assert.equal(a.game.appid, b.game.appid);
  assert.deepEqual(
    a.reel.map((g) => g.appid),
    b.reel.map((g) => g.appid),
  );
  assert.equal(a.seed!.phrase, "banana");
  assert.match(a.seed!.digest, /^[0-9a-f]{8}$/);
  assert.equal(ids(db)[a.seed!.roll - 1], a.game.appid, "roll is the pick's place in the pool");
  assert.equal(history(db, STEAM_ID)[0].filters!.seed, "banana");

  const counts = new Map<number, number>();
  for (let i = 0; i < 700; i++) {
    const g = spin(db, STEAM_ID, { seed: `word ${i}` }, NOW)!.game.appid;
    counts.set(g, (counts.get(g) ?? 0) + 1);
  }
  assert.deepEqual([...counts.keys()].sort((x, y) => x - y), ids(db));
  for (const n of counts.values()) assert.ok(n > 60 && n < 140, `uneven spread: ${[...counts]}`);

  assert.equal(normalizeSeed("Ｂａｎａｎａ\t SPLIT"), "banana split");
  const d = seededDraws("x");
  for (let i = 0; i < 200; i++) assert.ok(d.next(3) < 3);
});

test("tiers: owned games only, moving bumps to newest, Never again leaves the pool", () => {
  const db = fixture();
  assert.equal(setTier(db, STEAM_ID, 9999, "s", NOW), false);
  assert.ok(setTier(db, STEAM_ID, 1, "s", NOW));
  assert.ok(setTier(db, STEAM_ID, 4, "s", NOW + 1));
  assert.ok(setTier(db, STEAM_ID, 1, "s", NOW + 2), "same tier again keeps its place");
  assert.deepEqual(listTiers(db, STEAM_ID).map((t) => [t.appid, t.tier, t.placedAt]), [
    [4, "s", NOW + 1],
    [1, "s", NOW],
  ]);
  assert.ok(setTier(db, STEAM_ID, 1, "never", NOW + 3));
  assert.equal(tierOf(db, STEAM_ID, 1), "never");
  assert.ok(!ids(db).includes(1));
  assert.ok(ids(db).includes(4), "other tiers stay in the pool");
  assert.ok(setTier(db, STEAM_ID, 4, "d", NOW + 4));
  assert.equal(tierOf(db, STEAM_ID, 4), "d");
  assert.ok(ids(db).includes(4), "D games stay in the pool");
  assert.ok(clearTier(db, STEAM_ID, 1));
  assert.equal(tierOf(db, STEAM_ID, 1), null);
  assert.ok(ids(db).includes(1));
});

test("routes: tiers, seeded spins and the VR flag", async () => {
  const db = fixture();
  const app = await buildApp(loadConfig({ STEAM_ID, DATA_DIR: "." }), db, { webRoot: "does-not-exist" });
  const call = (method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: object) =>
    app.inject({ method, url, ...(payload ? { payload } : {}) });

  db.prepare("UPDATE apps SET store_fetched_at = 1 WHERE appid = 5").run(); // no store fetch in tests
  assert.equal((await call("PUT", "/api/tiers/5", { tier: "z" })).statusCode, 400);
  assert.equal((await call("PUT", "/api/tiers/9999", { tier: "a" })).statusCode, 404);
  assert.equal((await call("PUT", "/api/tiers/5", { tier: "a" })).statusCode, 200);
  const t = (await call("GET", "/api/tiers")).json();
  assert.deepEqual(t.tiers, ["s", "a", "b", "c", "d", "f", "never"]);
  assert.deepEqual(t.entries.map((e: { appid: number; tier: string }) => [e.appid, e.tier]), [[5, "a"]]);
  assert.equal((await call("GET", "/api/games/5")).json().tier, "a");
  assert.equal((await call("DELETE", "/api/tiers/5")).statusCode, 200);
  assert.equal((await call("GET", "/api/games/5")).json().tier, null);

  const one = (await call("POST", "/api/spin", { seed: "pizza" })).json();
  const two = (await call("POST", "/api/spin", { seed: "PIZZA" })).json();
  assert.equal(one.game.appid, two.game.appid);
  assert.equal(one.seed.phrase, "pizza");

  db.prepare("UPDATE apps SET category_ids_json = '[54]' WHERE appid IN (1, 4, 5, 6, 7, 8)").run();
  assert.equal((await call("GET", "/api/pool?excludeVr=1")).json().count, 1);
  assert.equal((await call("POST", "/api/spin", { excludeVr: true })).json().game.appid, 12);
});

test("tiers: games can be placed before another, at the end, or at the front", () => {
  const db = fixture();
  const order = () => listTiers(db, STEAM_ID).filter((t) => t.tier === "a").map((t) => t.appid);
  for (const id of [1, 2, 3]) setTier(db, STEAM_ID, id, "a", NOW + id);
  assert.deepEqual(order(), [3, 2, 1], "new games go to the front");
  setTier(db, STEAM_ID, 1, "a", NOW + 10, { before: 3 });
  assert.deepEqual(order(), [1, 3, 2]);
  setTier(db, STEAM_ID, 1, "a", NOW + 11, { before: null });
  assert.deepEqual(order(), [3, 2, 1]);
  assert.equal(listTiers(db, STEAM_ID).find((t) => t.appid === 1)!.placedAt, NOW + 1, "reordering keeps when it was ranked");
  setTier(db, STEAM_ID, 4, "a", NOW + 12, { before: 2 });
  assert.deepEqual(order(), [3, 4, 2, 1], "a game from outside lands where it was dropped");
  setTier(db, STEAM_ID, 2, "s", NOW + 13);
  assert.deepEqual(order(), [3, 4, 1]);
  setTier(db, STEAM_ID, 5, "a", NOW + 14, { before: 999 });
  assert.deepEqual(order(), [3, 4, 1, 5], "an unknown neighbour means the end");
});

test("routes: tier placement takes a before game", async () => {
  const db = fixture();
  const app = await buildApp(loadConfig({ STEAM_ID, DATA_DIR: "." }), db, { webRoot: "does-not-exist" });
  const put = (appid: number, payload: object) => app.inject({ method: "PUT", url: `/api/tiers/${appid}`, payload });
  await put(1, { tier: "b" });
  await put(2, { tier: "b" });
  assert.equal((await put(3, { tier: "b", before: 1 })).statusCode, 200);
  assert.equal((await put(4, { tier: "b", before: "x" })).statusCode, 400);
  assert.equal((await put(4, { tier: "b", before: null })).statusCode, 200);
  const entries = (await app.inject({ method: "GET", url: "/api/tiers" })).json().entries as { appid: number; position: number }[];
  assert.deepEqual(entries.map((e) => [e.appid, e.position]), [
    [2, 0],
    [3, 1],
    [1, 2],
    [4, 3],
  ]);
});

test("history: clearing it keeps Never and Not tonight marks", async () => {
  const db = fixture();
  const a = spin(db, STEAM_ID, {}, NOW)!;
  setOutcome(db, STEAM_ID, a.pickId, "never", NOW);
  spin(db, STEAM_ID, {}, NOW);
  assert.equal(history(db, STEAM_ID).length, 2);
  assert.equal(clearHistory(db, STEAM_ID), 2);
  assert.deepEqual(history(db, STEAM_ID), []);
  assert.ok(!ids(db).includes(a.game.appid), "the Never game stays out of the pool");
  assert.equal(activeMarks(db, STEAM_ID, NOW).length, 1);

  const app = await buildApp(loadConfig({ STEAM_ID, DATA_DIR: "." }), db, { webRoot: "does-not-exist" });
  spin(db, STEAM_ID, {}, NOW);
  const res = await app.inject({ method: "DELETE", url: "/api/picks" });
  assert.deepEqual(res.json(), { ok: true, deleted: 1 });
  assert.equal((await app.inject({ method: "GET", url: "/api/picks" })).json().picks.length, 0);
});

test("pool: Steam Deck filter keeps Verified, or Verified and Playable; unknown ratings are out", async () => {
  const db = fixture();
  const set = db.prepare("UPDATE apps SET deck_compat = ? WHERE appid = ?");
  set.run(3, 1);
  set.run(2, 4);
  set.run(1, 5);
  set.run(0, 6);
  assert.deepEqual(ids(db, { deck: "verified" }), [1]);
  assert.deepEqual(ids(db, { deck: "playable" }), [1, 4]);

  const app = await buildApp(loadConfig({ STEAM_ID, DATA_DIR: "." }), db, { webRoot: "does-not-exist" });
  assert.equal((await app.inject({ url: "/api/pool?deck=verified" })).json().count, 1);
  assert.equal((await app.inject({ url: "/api/pool?deck=bogus" })).json().count, 7, "an unknown value is no filter");
  const s = await app.inject({ method: "POST", url: "/api/spin", payload: { deck: "playable" } });
  assert.ok([1, 4].includes(s.json().game.appid));
  assert.deepEqual(history(db, STEAM_ID)[0].filters, { deck: "playable" });
  await app.close();
});

test("genre and era: descriptive tags are skipped, decades from the release date", () => {
  const names = new Map([
    [492, "Indie"],
    [19, "Action"],
    [4182, "Singleplayer"],
    [1628, "Metroidvania"],
    [1667, "Horror"],
  ]);
  assert.equal(genreOf([492, 19, 4182, 1628, 1667], names), "Metroidvania", "a specific genre beats a broad one");
  assert.equal(genreOf([492, 19, 4182], names), "Action");
  assert.equal(genreOf([492, 4182], names), "Other", "no genre at all");
  assert.equal(genreOf([], names), "Untagged");
  assert.equal(eraOf(Date.UTC(2014, 5, 1) / 1000), "2010s");
  assert.equal(eraOf(Date.UTC(1999, 11, 31) / 1000), "1990s");
  assert.equal(eraOf(null), "Undated");
  assert.equal(eraOf(0), "Undated");
});

test("slots: same seed, same game as the strip; the genre and era reels land on the pick's", () => {
  const db = fixture();
  // Steam sends original_release_date 0 when it has none.
  const year = (y: number) => JSON.stringify({ release: { original_release_date: 0, steam_release_date: Date.UTC(y, 0, 15) / 1000 } });
  const setRelease = db.prepare("UPDATE apps SET items_json = ? WHERE appid = ?");
  for (const [id, y] of [[1, 2004], [4, 2016], [5, 2018], [6, 2021], [7, 2009], [8, 2015], [12, 1998]]) setRelease.run(year(y), id);

  for (const seed of ["banana", "rocket", "owl", "tuesday"]) {
    const strip = spin(db, STEAM_ID, { seed }, NOW)!;
    const slots = spin(db, STEAM_ID, { seed }, NOW, "slots")!;
    assert.equal(slots.game.appid, strip.game.appid, `seed ${seed}`);
    assert.equal(strip.slots, undefined);
    const s = slots.slots!;
    assert.equal(s.genre.strip[slots.pickIndex], s.genre.label);
    assert.equal(s.era.strip[slots.pickIndex], s.era.label);
    assert.equal(s.genre.strip.length, slots.reel.length);
    assert.equal(slots.reel[slots.pickIndex].appid, slots.game.appid);
    assert.ok(s.era.count >= 1 && s.era.count <= s.genre.count && s.genre.count <= slots.poolSize);
  }

  // Game 5 is a Horror game from the 2010s; the only other one in the pool is... none (1 is
  // 2000s, 7 is 2000s), so its game reel falls back to the other Horror games.
  const pool = buildPool(db, STEAM_ID, { tags: [1667] }, NOW).games.map((g) => g.appid);
  assert.deepEqual(pool.sort(), [1, 5, 7]);
  let checked = 0;
  for (let i = 0; i < 200 && checked < 3; i++) {
    const r = spin(db, STEAM_ID, { tags: [1667] }, NOW, "slots")!;
    if (r.game.appid !== 5) continue;
    checked++;
    assert.deepEqual(r.slots!.genre, { ...r.slots!.genre, label: "Horror", count: 3 });
    assert.deepEqual({ label: r.slots!.era.label, count: r.slots!.era.count }, { label: "2010s", count: 1 });
    for (const [i, g] of r.reel.entries()) if (i !== r.pickIndex) assert.ok([1, 7].includes(g.appid));
  }
  assert.equal(checked, 3);
});

test("bracket: distinct pool games, a power of two, seeded brackets repeat, and the winner is recorded", async () => {
  const db = fixture();
  // The pool is [1, 4, 5, 6, 7, 8, 12]: seven games make a bracket of four.
  const b = bracket(db, STEAM_ID, {}, NOW)!;
  assert.equal(b.games.length, 4);
  assert.equal(new Set(b.games.map((g) => g.appid)).size, 4);
  assert.ok(b.games.every((g) => [1, 4, 5, 6, 7, 8, 12].includes(g.appid)));
  assert.equal(b.poolSize, 7);
  assert.deepEqual(b.games.find((g) => g.appid === 1)?.tags ?? ["Horror", "Platformer"], ["Horror", "Platformer"]);
  assert.equal(bracket(db, STEAM_ID, { collection: "uc-next" }, NOW)!.games.length, 2);
  assert.equal(bracket(db, STEAM_ID, { collection: "uc-beat" }, NOW), null, "one game is no bracket");
  const seeded = (seed: string) => bracket(db, STEAM_ID, { seed }, NOW)!.games.map((g) => g.appid).join();
  assert.equal(seeded("Owl "), seeded("owl"));

  const before = history(db, STEAM_ID).length;
  const won = bracketWinner(db, STEAM_ID, b.games[0].appid, 4, { excludeVr: true }, NOW);
  assert.equal(won.game.appid, b.games[0].appid);
  const h = history(db, STEAM_ID);
  assert.equal(h.length, before + 1);
  assert.deepEqual(h[0].filters, { excludeVr: true, bracket: 4 });
  assert.throws(() => bracketWinner(db, STEAM_ID, 3, 4, {}, NOW), /isn't in the pool/, "a Completed game can't win");

  const app = await buildApp(loadConfig({ STEAM_ID, DATA_DIR: "." }), db, { webRoot: "does-not-exist" });
  const r = await app.inject({ method: "POST", url: "/api/bracket", payload: { tags: [1667] } });
  assert.equal(r.json().games.length, 2);
  assert.equal((await app.inject({ method: "POST", url: "/api/bracket", payload: { collection: "uc-beat" } })).statusCode, 409);
  const w = await app.inject({ method: "POST", url: "/api/bracket/winner", payload: { appid: r.json().games[1].appid, size: 2, tags: [1667] } });
  assert.equal(w.statusCode, 200);
  assert.ok(w.json().pickId > 0);
  assert.equal((await app.inject({ method: "POST", url: "/api/bracket/winner", payload: { appid: 3 } })).statusCode, 409);
  assert.equal((await app.inject({ method: "POST", url: "/api/bracket/winner", payload: { appid: "x" } })).statusCode, 400);
  await app.close();
});

test("pool: give it another shot takes games played 1-3 hours and idle a year, with the usual exclusions", async () => {
  const db = fixture();
  const set = db.prepare("UPDATE owned_games SET playtime_minutes = ?, last_played = ? WHERE appid = ?");
  const old = NOW - 400 * DAY;
  set.run(90, old, 1); // in
  set.run(60, null, 7); // in: never-recorded date counts as long ago
  set.run(180, old, 8); // in: edge of the range
  set.run(90, NOW - 30 * DAY, 4); // played last month
  set.run(59, old, 5); // too short
  set.run(181, old, 6); // too long
  set.run(120, old, 2); // Hidden
  set.run(120, old, 3); // in a "Completed" collection
  set.run(120, old, 11); // DLC
  assert.deepEqual(ids(db, { shot: true }), [1, 7, 8]);
  assert.deepEqual(ids(db, { shot: true, tags: [1667] }), [1, 7], "other filters still apply");
  assert.ok(!ids(db).includes(1), "the normal pool is still unplayed games only");

  const app = await buildApp(loadConfig({ STEAM_ID, DATA_DIR: "." }), db, { webRoot: "does-not-exist" });
  // The route uses the real clock, so compare with the pool at the real time.
  const live = ids(db, { shot: true }, Math.floor(Date.now() / 1000));
  assert.equal((await app.inject({ url: "/api/pool?shot=1" })).json().count, live.length);
  const s = await app.inject({ method: "POST", url: "/api/spin", payload: { shot: true } });
  assert.ok(live.includes(s.json().game.appid));
  assert.deepEqual(history(db, STEAM_ID)[0].filters, { shot: true });
  await app.close();
});
