import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb, type Db } from "../src/db.js";
import { storeOwnedGames } from "../src/sync/owned.js";
import { parsePeriod, wrapped, wrappedPeriods } from "../src/wrapped.js";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";

const STEAM_ID = "76561197960278073";
/** Local noon on a date, in seconds. */
const at = (y: number, m: number, d: number) => new Date(y, m - 1, d, 12).getTime() / 1000;
const NOW = at(2026, 12, 20);

/**
 * Games 1-6. 1-4 played in 2026 (1 most hours); 5 last played in 2025; 6 never.
 * 1-3 are Roguelike (tag 1716), 4-6 Point & Click (tag 1698). 1 is released 1997.
 */
function fixture(): Db {
  const db = openDb(":memory:");
  const hours: Record<number, number> = { 1: 6000, 2: 600, 3: 300, 4: 120, 5: 900, 6: 0 };
  storeOwnedGames(
    db,
    STEAM_ID,
    [1, 2, 3, 4, 5, 6].map((appid) => ({ appid, name: `Game ${appid}`, playtime_forever: hours[appid] })),
  );
  db.prepare("INSERT INTO tags (tagid, name) VALUES (1716, 'Roguelike'), (1698, 'Point & Click')").run();
  const set = db.prepare("UPDATE apps SET type = 'game', tag_ids_json = ?, items_json = ? WHERE appid = ?");
  for (let id = 1; id <= 6; id++) {
    const released = id === 1 ? at(1997, 6, 1) : at(2015, 6, 1);
    set.run(JSON.stringify([id <= 3 ? 1716 : 1698]), JSON.stringify({ release: { original_release_date: released } }), id);
  }
  const played = db.prepare("UPDATE owned_games SET last_played = ? WHERE appid = ?");
  played.run(at(2026, 12, 18), 1);
  played.run(at(2026, 3, 10), 2);
  played.run(at(2026, 12, 2), 3);
  played.run(at(2026, 7, 4), 4);
  played.run(at(2025, 11, 1), 5);

  const log = db.prepare("INSERT INTO play_log (steamid, day, appid, minutes) VALUES (?, ?, ?, ?)");
  log.run(STEAM_ID, "2026-12-16", 1, 120);
  log.run(STEAM_ID, "2026-12-17", 1, 60);
  log.run(STEAM_ID, "2026-12-17", 3, 30);
  log.run(STEAM_ID, "2026-12-18", 1, 45);
  log.run(STEAM_ID, "2026-12-20", 3, 15);

  const ach = (items: { achieved: boolean; unlockTime: number | null; percent: number | null; name?: string }[]) =>
    JSON.stringify({
      has: true,
      items: items.map((a, i) => ({ apiName: `A${i}`, name: a.name ?? `Ach ${i}`, description: "", hidden: false, icon: `https://x/${i}.jpg`, iconGray: null, ...a })),
    });
  const store = db.prepare("INSERT INTO achievements (steamid, appid, fetched_at, data_json) VALUES (?, ?, ?, ?)");
  // Game 1: three unlocked in 2026 (one very rare), one in 2025, one locked.
  store.run(
    STEAM_ID,
    1,
    NOW,
    ach([
      { achieved: true, unlockTime: at(2026, 12, 16), percent: 1.2, name: "Rare one" },
      { achieved: true, unlockTime: at(2026, 5, 1), percent: 40 },
      { achieved: true, unlockTime: at(2026, 12, 17), percent: null },
      { achieved: true, unlockTime: at(2025, 5, 1), percent: 0.5 },
      { achieved: false, unlockTime: null, percent: 2 },
    ]),
  );
  // Game 3: completed in December 2026.
  store.run(STEAM_ID, 3, NOW, ach([{ achieved: true, unlockTime: at(2026, 11, 1), percent: 30 }, { achieved: true, unlockTime: at(2026, 12, 2), percent: 9 }]));
  store.run(STEAM_ID, 2, NOW, JSON.stringify({ has: false, items: [] }));

  const tier = db.prepare("INSERT INTO tiers (steamid, appid, tier, placed_at, position) VALUES (?, ?, ?, ?, 0)");
  tier.run(STEAM_ID, 1, "s", at(2026, 12, 10));
  tier.run(STEAM_ID, 2, "s", at(2026, 4, 1));
  tier.run(STEAM_ID, 3, "a", at(2026, 12, 11));
  tier.run(STEAM_ID, 4, "f", at(2026, 12, 12));
  tier.run(STEAM_ID, 5, "c", at(2025, 12, 12));

  const pick = db.prepare("INSERT INTO picks (steamid, appid, picked_at, outcome, playtime_at_pick, filters_json) VALUES (?, ?, ?, ?, ?, ?)");
  pick.run(STEAM_ID, 3, at(2026, 12, 1), "play", 200, "{}"); // gained 100 minutes since: followed through
  pick.run(STEAM_ID, 4, at(2026, 12, 3), "play", 110, JSON.stringify({ bracket: 16 })); // gained 10: not
  pick.run(STEAM_ID, 6, at(2026, 12, 4), "reroll", 0, null);
  pick.run(STEAM_ID, 6, at(2026, 6, 4), "never", 0, null);
  pick.run(STEAM_ID, 5, at(2025, 6, 4), "play", 0, null);

  const snap = db.prepare("INSERT INTO daily_stats (steamid, day, owned, unplayed, backlog, total_minutes, recorded_at) VALUES (?, ?, 6, 1, ?, 0, 0)");
  snap.run(STEAM_ID, "2026-12-16", 40);
  snap.run(STEAM_ID, "2026-12-19", 37);
  return db;
}

test("wrapped: a year", () => {
  const w = wrapped(fixture(), STEAM_ID, { kind: "year", year: 2026 }, NOW);
  assert.equal(w.period.label, "2026");
  assert.equal(w.period.partial, true);
  assert.equal(w.played.count, 4);
  assert.deepEqual(
    w.played.games.map((g) => g.appid),
    [1, 2, 3, 4],
    "by lifetime hours",
  );
  assert.equal(w.oldest?.appid, 1);
  assert.equal(w.oldest?.year, 1997);

  assert.equal(w.hours?.minutes, 270);
  assert.equal(w.hours?.days, 4);
  assert.equal(w.hours?.longestStreak, 3, "16, 17, 18; the 20th starts a new run");
  assert.equal(w.hours?.since, "2026-12-16", "logging started after the year did");
  assert.deepEqual(w.hours?.top.map((g) => [g.appid, g.minutes]), [[1, 225], [3, 45]]);
  assert.deepEqual(w.hours?.busiestDay, { day: "2026-12-16", minutes: 120 });

  assert.equal(w.achievements.unlocked, 5, "three in game 1 and two in game 3; 2025's is out");
  assert.equal(w.achievements.games, 2);
  assert.deepEqual(
    w.achievements.rarest.map((a) => [a.name, a.percent]),
    [["Rare one", 1.2], ["Ach 1", 9], ["Ach 0", 30]],
    "rarest first; unknown rarity is left out",
  );
  assert.equal(w.achievements.rarest[0].index, 0);
  assert.ok(w.achievements.rarest[0].iconV);
  assert.deepEqual(w.achievements.perfect.map((g) => g.appid), [3]);
  assert.deepEqual(w.achievements.coverage, { have: 3, of: 4 }, "game 4 not fetched yet");

  assert.equal(w.tiers.placed, 4);
  assert.deepEqual(w.tiers.counts, { s: 2, a: 1, b: 0, c: 0, d: 0, f: 1, never: 0 });
  assert.deepEqual(w.tiers.top.map((g) => g.appid), [1, 2]);
  assert.equal(w.tiers.favoriteGenre?.genre, "Roguelike");

  assert.deepEqual(w.spins, { picks: 4, play: 2, followed: 1, brackets: 1, rerolls: 1, never: 1 });
  assert.deepEqual(w.backlog, { from: 40, to: 37, fromDay: "2026-12-16", toDay: "2026-12-19" });
  assert.equal(w.persona.plays, "Roguelike");
  assert.equal(w.persona.hoards, "Point & Click");
});

test("wrapped: a month, and an earlier year", () => {
  const db = fixture();
  const nov = wrapped(db, STEAM_ID, { kind: "month", year: 2026, month: 11 }, NOW);
  assert.equal(nov.period.label, "November 2026");
  assert.equal(nov.period.partial, false);
  assert.equal(nov.hours, null, "nothing logged");
  assert.equal(nov.played.count, 0);
  assert.equal(nov.achievements.unlocked, 1);
  assert.deepEqual(nov.achievements.perfect, [], "game 3's last unlock was in December");

  const dec = wrapped(db, STEAM_ID, { kind: "month", year: 2026, month: 12 }, NOW);
  assert.deepEqual(dec.played.games.map((g) => g.appid), [1, 3]);
  assert.equal(dec.hours?.since, "2026-12-16");
  assert.equal(dec.tiers.placed, 3);
  assert.equal(dec.spins.picks, 3);

  const y2025 = wrapped(db, STEAM_ID, { kind: "year", year: 2025 }, NOW);
  assert.equal(y2025.period.partial, false);
  assert.deepEqual(y2025.played.games.map((g) => g.appid), [5]);
  assert.equal(y2025.achievements.unlocked, 1);
  assert.equal(y2025.hours, null);
  assert.equal(y2025.backlog, null);
});

test("wrapped: periods", () => {
  const now = new Date(2026, 11, 20);
  assert.deepEqual(parsePeriod(undefined, now), { kind: "year", year: 2026 });
  assert.deepEqual(parsePeriod("2025", now), { kind: "year", year: 2025 });
  assert.deepEqual(parsePeriod("2026-03", now), { kind: "month", year: 2026, month: 3 });
  for (const bad of ["2027", "2026-13", "2026-00", "1999", "26", "2026-1", "x"]) assert.equal(parsePeriod(bad, now), null, bad);
  assert.equal(parsePeriod("2027-01", now), null, "the future");

  const db = fixture();
  const p = wrappedPeriods(db, STEAM_ID, now);
  assert.deepEqual(p.years, ["2026", "2025"]);
  assert.equal(p.months[0], "2026-12", "newest first");
  assert.equal(p.months.at(-1), "2025-06", "from the first recorded pick");
});

test("route: /api/wrapped", async () => {
  const db = fixture();
  const app = await buildApp(loadConfig({ STEAM_ID, DATA_DIR: "." }), db, { webRoot: "does-not-exist" });
  const res = await app.inject({ url: "/api/wrapped?period=2025" });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().wrapped.period.key, "2025");
  assert.ok(Array.isArray(res.json().periods.months));
  assert.equal((await app.inject({ url: "/api/wrapped?period=nope" })).statusCode, 400);
  assert.equal((await app.inject({ url: "/api/wrapped" })).json().wrapped.period.kind, "year");
  await app.close();
});
