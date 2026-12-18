import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../src/db.js";
import { storeOwnedGames } from "../src/sync/owned.js";
import { activityDay, recordSnapshot, snapshotSummary } from "../src/stats.js";

const STEAM_ID = "76561197960278073";
const local = (y: number, m: number, d: number, h: number) => Math.floor(new Date(y, m - 1, d, h).getTime() / 1000);

test("activity day: play before 5 am counts toward the night before", () => {
  assert.equal(activityDay(local(2026, 6, 10, 2)), "2026-06-09");
  assert.equal(activityDay(local(2026, 6, 10, 6)), "2026-06-10");
  assert.equal(activityDay(local(2026, 1, 1, 4)), "2025-12-31");
});

test("play log: minutes gained between syncs land on the last-played day and add up; new games aren't logged", () => {
  const db = openDb(":memory:");
  const t0 = local(2026, 6, 1, 12);
  storeOwnedGames(db, STEAM_ID, [{ appid: 1, name: "One", playtime_forever: 100 }, { appid: 2, name: "Two", playtime_forever: 0 }], t0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM play_log").get()!.n, 0, "the first sync logs nothing");

  const evening = local(2026, 6, 1, 21);
  const r = storeOwnedGames(
    db,
    STEAM_ID,
    [
      { appid: 1, name: "One", playtime_forever: 160, rtime_last_played: evening },
      { appid: 2, name: "Two", playtime_forever: 0 },
      { appid: 3, name: "Three", playtime_forever: 900, rtime_last_played: evening },
    ],
    local(2026, 6, 2, 4),
  );
  assert.equal(r.played, 60);
  // Later the same night: more play, same day.
  storeOwnedGames(
    db,
    STEAM_ID,
    [
      { appid: 1, name: "One", playtime_forever: 190, rtime_last_played: local(2026, 6, 2, 1) },
      { appid: 2, name: "Two", playtime_forever: 0 },
      { appid: 3, name: "Three", playtime_forever: 900, rtime_last_played: evening },
    ],
    local(2026, 6, 2, 4) + 60,
  );
  const rows = db.prepare("SELECT day, appid, minutes FROM play_log ORDER BY day, appid").all();
  assert.deepEqual(
    rows.map((x) => ({ ...x })),
    [{ day: "2026-06-01", appid: 1, minutes: 90 }],
  );
});

test("snapshot: one row a day of library totals, replaced by a later sync that day", () => {
  const db = openDb(":memory:");
  const t = local(2026, 6, 3, 4);
  storeOwnedGames(
    db,
    STEAM_ID,
    [
      { appid: 1, name: "One", playtime_forever: 0 },
      { appid: 2, name: "Two", playtime_forever: 0 },
      { appid: 3, name: "Three", playtime_forever: 120 },
    ],
    t,
  );
  db.prepare("UPDATE apps SET type = 'game', items_fetched_at = 1").run();
  const snap = recordSnapshot(db, STEAM_ID, t);
  assert.deepEqual(snap, { day: "2026-06-02", owned: 3, unplayed: 2, backlog: 2, totalMinutes: 120 });

  db.prepare("UPDATE owned_games SET playtime_minutes = 30 WHERE appid = 1").run();
  recordSnapshot(db, STEAM_ID, t + 600);
  recordSnapshot(db, STEAM_ID, t + 86400);
  const rows = db.prepare("SELECT day, unplayed, backlog, total_minutes FROM daily_stats ORDER BY day").all();
  assert.deepEqual(
    rows.map((x) => ({ ...x })),
    [
      { day: "2026-06-02", unplayed: 1, backlog: 1, total_minutes: 150 },
      { day: "2026-06-03", unplayed: 1, backlog: 1, total_minutes: 150 },
    ],
  );
  assert.deepEqual(snapshotSummary(db, STEAM_ID), { days: 2, since: "2026-06-02", playLogDays: 0 });
});
