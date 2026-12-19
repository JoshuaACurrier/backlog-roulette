import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb, type Db } from "../src/db.js";
import { storeOwnedGames } from "../src/sync/owned.js";
import { buildPool, setOutcome, spin } from "../src/randomizer.js";
import { setTier } from "../src/tiers.js";
import { statsReport } from "../src/report.js";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";

const STEAM_ID = "76561197960278073";
const NOW = 1_800_000_000;
const DAY = 86400;
const RPG = 122;
const PUZZLE = 1664;
const year = (y: number) => Date.UTC(y, 5, 1) / 1000;

/**
 * 1-4 unplayed Puzzle games (1990, 2005, 2005, undated); 5-7 RPGs played 600 min each
 * (2015); 8 an RPG played 90 min two years ago (another shot); 9 a Puzzle game played
 * 120 min last month (not yet another shot); 10 unplayed DLC.
 */
function fixture(): Db {
  const db = openDb(":memory:");
  const played: Record<number, [number, number | undefined]> = {
    5: [600, NOW - 10 * DAY],
    6: [600, NOW - 10 * DAY],
    7: [600, NOW - 10 * DAY],
    8: [90, NOW - 730 * DAY],
    9: [120, NOW - 30 * DAY],
  };
  storeOwnedGames(
    db,
    STEAM_ID,
    Array.from({ length: 10 }, (_, i) => i + 1).map((appid) => ({
      appid,
      name: `Game ${appid}`,
      playtime_forever: played[appid]?.[0] ?? 0,
      rtime_last_played: played[appid]?.[1],
    })),
    NOW - 1000 * DAY,
  );
  db.prepare(`INSERT INTO tags (tagid, name) VALUES (${RPG}, 'RPG'), (${PUZZLE}, 'Puzzle')`).run();
  const set = db.prepare("UPDATE apps SET type = ?, tag_ids_json = ?, items_json = ?, items_fetched_at = 1 WHERE appid = ?");
  const rel: Record<number, number | null> = { 1: 1990, 2: 2005, 3: 2005, 4: null, 5: 2015, 6: 2015, 7: 2015, 8: 2015, 9: 2020, 10: 2020 };
  for (let id = 1; id <= 10; id++) {
    const r = rel[id];
    set.run(
      id === 10 ? "dlc" : "game",
      JSON.stringify([id >= 5 && id <= 8 ? RPG : PUZZLE]),
      JSON.stringify({ release: { original_release_date: 0, ...(r ? { steam_release_date: year(r) } : {}) } }),
      id,
    );
  }
  return db;
}

test("stats: totals, buy vs play by genre, eras and the oldest unplayed game", () => {
  const db = fixture();
  const r = statsReport(db, STEAM_ID, NOW);
  assert.deepEqual(r.totals, { owned: 10, playable: 9, unplayed: 4, minutes: 2010, backlog: 4, ranked: 0 });
  const puzzle = r.buyVsPlay.find((g) => g.genre === "Puzzle")!;
  const rpg = r.buyVsPlay.find((g) => g.genre === "RPG")!;
  assert.deepEqual([puzzle.unplayed, puzzle.unplayedShare, puzzle.minutes], [4, 1, 120]);
  assert.deepEqual([rpg.unplayed, rpg.minutesShare], [0, 1890 / 2010]);
  assert.deepEqual(r.eras[0], { year: 1990, played: 0, unplayed: 1 });
  assert.equal(r.eras.length, 2020 - 1990 + 1, "every year in the range, empty ones too");
  assert.deepEqual(r.eras.find((e) => e.year === 2005), { year: 2005, played: 0, unplayed: 2 });
  assert.deepEqual(r.undated, { played: 0, unplayed: 1 });
  assert.equal(r.oldestUnplayed?.appid, 1);
  assert.equal(r.oldestUnplayed?.year, 1990);
});

test("give it another shot: an hour to three, not played for a year; it's a spin option too", () => {
  const db = fixture();
  assert.deepEqual(statsReport(db, STEAM_ID, NOW).anotherShot.games.map((g) => g.appid), [8]);
  assert.deepEqual(buildPool(db, STEAM_ID, { shot: true }, NOW).games.map((g) => g.appid), [8]);
  assert.equal(spin(db, STEAM_ID, { shot: true }, NOW)!.game.appid, 8);
});

test("stats: spin follow-through and tier mix by genre", () => {
  const db = fixture();
  const a = spin(db, STEAM_ID, {}, NOW)!;
  const b = spin(db, STEAM_ID, {}, NOW)!;
  spin(db, STEAM_ID, {}, NOW);
  setOutcome(db, STEAM_ID, a.pickId, "play", NOW);
  setOutcome(db, STEAM_ID, b.pickId, "play", NOW);
  db.prepare("UPDATE owned_games SET playtime_minutes = 45 WHERE appid = ?").run(a.game.appid);
  for (const [id, t] of [[5, "s"], [6, "s"], [7, "a"], [8, "f"], [1, "b"]] as const) setTier(db, STEAM_ID, id, t, NOW);
  const r = statsReport(db, STEAM_ID, NOW);
  assert.deepEqual(r.followThrough.outcomes, { play: 2, reroll: 0, not_tonight: 0, never: 0, none: 1 });
  assert.equal(r.followThrough.playedSince, a.game.appid === b.game.appid ? 2 : 1);
  assert.deepEqual(r.tierByGenre, [{ genre: "RPG", counts: { s: 2, a: 1, b: 0, c: 0, d: 0, f: 1 }, total: 4 }], "Puzzle has under 3 ranked");
});

test("routes: /api/stats", async () => {
  const db = fixture();
  const app = await buildApp(loadConfig({ STEAM_ID, DATA_DIR: "." }), db, { webRoot: "does-not-exist" });
  const r = await app.inject({ url: "/api/stats" });
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().totals.owned, 10);
  assert.equal((await app.inject({ url: "/api/pool?shot=1" })).json().count, 1);
  await app.close();
});
