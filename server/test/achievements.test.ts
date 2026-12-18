import { afterEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDb, type Db } from "../src/db.js";
import { storeOwnedGames } from "../src/sync/owned.js";
import { AchievementsError, AchievementStore, combineAchievements } from "../src/achievements.js";
import { ImageCache } from "../src/images.js";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";

const STEAM_ID = "76561197960278073";
const KEY = "SECRETKEY0123456789";
const ICONS = "https://steamcdn-a.akamaihd.net/steamcommunity/public/images/apps/10/";
const DAY = 86400;
const NOW = 1_800_000_000;

afterEach(() => mock.restoreAll());

function db(): Db {
  const d = openDb(":memory:");
  storeOwnedGames(d, STEAM_ID, [10, 20].map((appid) => ({ appid, name: `Game ${appid}`, playtime_forever: 60 })));
  return d;
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** Fake Steam: app 10 has three achievements, app 20 has none. */
function mockSteam(opts: { down?: boolean; private?: boolean } = {}) {
  return mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (opts.down) throw new TypeError(`fetch failed for ${url}`);
    const appid = url.searchParams.get("appid") ?? url.searchParams.get("gameid");
    if (url.hostname.endsWith("akamaihd.net")) return new Response(Buffer.alloc(300, 1), { headers: { "content-type": "image/jpeg" } });
    if (url.pathname.includes("GetPlayerAchievements")) {
      if (opts.private) return json({ playerstats: { error: "Profile is not public", success: false } }, 403);
      if (appid === "20") return json({ playerstats: { error: "Requested app has no stats", success: false } }, 400);
      return json({
        playerstats: {
          success: true,
          achievements: [
            { apiname: "A", achieved: 1, unlocktime: 1_700_000_000, name: "First", description: "Do it" },
            { apiname: "B", achieved: 0, unlocktime: 0, name: "Secret", description: "Shh" },
            { apiname: "C", achieved: 0, unlocktime: 0 },
          ],
        },
      });
    }
    if (url.pathname.includes("GetSchemaForGame")) {
      return json({
        game: {
          availableGameStats: {
            achievements: [
              { name: "A", displayName: "First", hidden: 0, icon: `${ICONS}a.jpg`, icongray: `${ICONS}a_bw.jpg` },
              { name: "B", displayName: "Secret", hidden: 1, icon: `${ICONS}b.jpg`, icongray: `${ICONS}b_bw.jpg` },
              { name: "C", displayName: "Third", description: "From the schema", hidden: 0 },
            ],
          },
        },
      });
    }
    if (url.pathname.includes("GetGlobalAchievementPercentages")) {
      return json({ achievementpercentages: { achievements: [{ name: "A", percent: "74.04" }, { name: "B", percent: 3.25 }] } });
    }
    return new Response("", { status: 404 });
  });
}

test("achievements: player, schema and rarity combine into one list", () => {
  const s = combineAchievements(
    [
      { apiname: "A", achieved: 1, unlocktime: 5, name: "First" },
      { apiname: "B", achieved: 0, unlocktime: 0 },
    ],
    [{ name: "B", displayName: "Second", description: "d", hidden: 1, icon: "i", icongray: "g" }],
    new Map([["A", 12.345]]),
  );
  assert.deepEqual(s.items, [
    { apiName: "A", name: "First", description: "", hidden: false, icon: null, iconGray: null, achieved: true, unlockTime: 5, percent: 12.3 },
    { apiName: "B", name: "Second", description: "d", hidden: true, icon: "i", iconGray: "g", achieved: false, unlockTime: null, percent: null },
  ]);
  assert.deepEqual(combineAchievements(null, [], new Map()), { has: false, items: [] });
});

test("achievements: fetched once, kept for a day, served stale when Steam is down", async () => {
  const d = db();
  const store = new AchievementStore(d, KEY, STEAM_ID);
  const steam = mockSteam();
  const [a, b] = await Promise.all([store.get(10, NOW), store.get(10, NOW)]);
  assert.equal(steam.mock.callCount(), 3, "one player, schema and rarity fetch for two requests");
  assert.deepEqual(a, b);
  assert.equal(a.total, 3);
  assert.equal(a.unlocked, 1);
  assert.deepEqual(
    a.items.map((x) => [x.name, x.hidden, x.percent, x.description]),
    [
      ["First", false, 74, "Do it"],
      ["Secret", true, 3.3, "Shh"],
      ["Third", false, null, "From the schema"],
    ],
  );
  assert.ok(a.items[0].iconV && a.items[0].iconGrayV);
  assert.equal(a.items[2].iconV, null);

  await store.get(10, NOW + DAY - 1);
  assert.equal(steam.mock.callCount(), 3, "still fresh");

  mock.restoreAll();
  mockSteam({ down: true });
  const stale = await store.get(10, NOW + DAY + 1);
  assert.equal(stale.total, 3);
  assert.match(stale.stale!, /network error/);
  assert.ok(!stale.stale!.includes(KEY), "no key in the message");
  await assert.rejects(store.get(20, NOW), (e: Error) => e instanceof AchievementsError && !e.message.includes(KEY));
});

test("achievements: games without any are remembered for a week; a private profile is an error", async () => {
  const d = db();
  const store = new AchievementStore(d, KEY, STEAM_ID);
  const steam = mockSteam();
  const none = await store.get(20, NOW);
  assert.deepEqual([none.has, none.total], [false, 0]);
  await store.get(20, NOW + 6 * DAY);
  assert.equal(steam.mock.callCount(), 1, "no schema or rarity calls, and no refetch within a week");
  mock.restoreAll();
  mockSteam({ private: true });
  await assert.rejects(store.get(10, NOW), /403.*Public/);
});

test("achievement icons go through the image cache", async () => {
  const d = db();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "br-ach-"));
  const steam = mockSteam();
  const view = await new AchievementStore(d, KEY, STEAM_ID).get(10, NOW);
  const cache = new ImageCache(d, dir, 10_000_000);
  const icon = await cache.get(10, "ach", 0);
  const gray = await cache.get(10, "achgray", 1);
  assert.ok(icon && gray);
  assert.equal(icon.version, view.items[0].iconV);
  assert.equal(gray.version, view.items[1].iconGrayV);
  assert.equal(await cache.get(10, "ach", 2), null, "no icon in the schema");
  const urls = steam.mock.calls.map((c) => String(c.arguments[0]));
  assert.ok(urls.includes(`${ICONS}a.jpg`) && urls.includes(`${ICONS}b_bw.jpg`));
});

test("routes: achievements need a key, and answer 502 when Steam fails with nothing cached", async () => {
  const noKey = await buildApp(loadConfig({ STEAM_ID, DATA_DIR: "." }), db(), { webRoot: "does-not-exist" });
  assert.equal((await noKey.inject({ method: "GET", url: "/api/games/10/achievements" })).statusCode, 503);

  // A temporary data folder: the icon request below writes to the image cache.
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "br-ach-app-"));
  const app = await buildApp(loadConfig({ STEAM_ID, STEAM_API_KEY: KEY, DATA_DIR: dataDir }), db(), { webRoot: "does-not-exist" });
  mockSteam();
  const ok = await app.inject({ method: "GET", url: "/api/games/10/achievements" });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.json().unlocked, 1);
  assert.equal((await app.inject({ method: "GET", url: "/api/img/10/ach/0" })).statusCode, 200);
  assert.equal((await app.inject({ method: "GET", url: "/api/img/10/ach/10000" })).statusCode, 404);
  mock.restoreAll();
  mockSteam({ down: true });
  const bad = await app.inject({ method: "GET", url: "/api/games/20/achievements" });
  assert.equal(bad.statusCode, 502);
  assert.ok(!bad.body.includes(KEY));
});

test("crawl: fetches games played since the cutoff, again only after they're played again", async () => {
  const d = db();
  storeOwnedGames(d, STEAM_ID, [10, 20, 30].map((appid) => ({ appid, name: `Game ${appid}`, playtime_forever: 60 })));
  const played = d.prepare("UPDATE owned_games SET last_played = ? WHERE appid = ?");
  played.run(NOW - 10 * DAY, 10);
  played.run(NOW - 20 * DAY, 20);
  played.run(NOW - 400 * DAY, 30); // before the cutoff
  const fetch = mockSteam();
  const store = new AchievementStore(d, KEY, STEAM_ID);
  const since = NOW - 365 * DAY;
  assert.deepEqual(await store.crawlPlayed(since, { delayMs: 0, now: () => NOW }), { due: 2, fetched: 2, failed: 0 });
  const calls = fetch.mock.callCount();
  assert.deepEqual(await store.crawlPlayed(since, { delayMs: 0, now: () => NOW }), { due: 0, fetched: 0, failed: 0 });
  assert.equal(fetch.mock.callCount(), calls, "nothing to do");
  played.run(NOW + DAY, 10);
  assert.deepEqual(await store.crawlPlayed(since, { delayMs: 0, now: () => NOW + 2 * DAY }), { due: 1, fetched: 1, failed: 0 });
});

test("crawl: failures are counted, and a run of them stops the crawl with a clean message", async () => {
  const d = db();
  storeOwnedGames(d, STEAM_ID, [1, 2, 3, 4, 5, 6, 7].map((appid) => ({ appid, name: `Game ${appid}`, playtime_forever: 60 })));
  d.prepare("UPDATE owned_games SET last_played = ?").run(NOW - DAY);
  mockSteam({ private: true });
  const store = new AchievementStore(d, KEY, STEAM_ID);
  await assert.rejects(store.crawlPlayed(NOW - 365 * DAY, { delayMs: 0, now: () => NOW }), (err: Error) => {
    assert.match(err.message, /5 games failed in a row/);
    assert.ok(!err.message.includes(KEY), "no key in the message");
    return true;
  });

  d.prepare("UPDATE owned_games SET last_played = NULL WHERE appid > 2").run();
  const r = await store.crawlPlayed(NOW - 365 * DAY, { delayMs: 0, now: () => NOW });
  assert.deepEqual(r, { due: 2, fetched: 0, failed: 2 });
});
