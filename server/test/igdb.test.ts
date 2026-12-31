import { afterEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { openDb, type Db } from "../src/db.js";
import { coopFromModes, coopMatches, crawlIgdb, filterTime, gameTime, IGDB_PAGE, IgdbClient, mergeCoop, type IgdbCoop } from "../src/igdb.js";
import { libraryListing } from "../src/library.js";
import { matchesCoop, matchesDeck, matchesTags, matchesTime } from "../../web/src/matching.js";
import { buildPool, history, spin } from "../src/randomizer.js";
import { storeOwnedGames } from "../src/sync/owned.js";

const STEAM_ID = "76561197960278073";
const ID = "test-client-id";
const SECRET = "test-client-secret";
const TOKEN = "test-access-token";
const FAST = { delayMs: 0, backoffMs: 0 };

afterEach(() => mock.restoreAll());

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

/** Answers the Twitch login and hands each IGDB query to `handler`. Returns the calls made. */
function mockIgdb(handler: (endpoint: string, body: string, n: number) => Response) {
  const calls: { endpoint: string; body: string }[] = [];
  mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const endpoint = url.startsWith("https://id.twitch.tv/") ? "login" : url.replace("https://api.igdb.com/v4/", "");
    calls.push({ endpoint, body: String(init.body) });
    if (endpoint === "login") return json({ access_token: TOKEN, expires_in: 5_000_000 });
    return handler(endpoint, String(init.body), calls.length);
  });
  return calls;
}

/** Games 1-6, all unplayed, with these store categories (null: delisted). */
function library(categories: Record<number, number[] | null> = {}): Db {
  const db = openDb(":memory:");
  storeOwnedGames(db, STEAM_ID, [1, 2, 3, 4, 5, 6].map((appid) => ({ appid, name: `Game ${appid}`, playtime_forever: 0 })));
  db.prepare("UPDATE apps SET type = 'game', items_fetched_at = 1, tag_ids_json = '[]', category_ids_json = '[2]'").run();
  for (const [appid, c] of Object.entries(categories)) {
    db.prepare("UPDATE apps SET category_ids_json = ? WHERE appid = ?").run(c && JSON.stringify(c), Number(appid));
  }
  return db;
}

const NO_COOP: IgdbCoop = { online: false, local: false, lan: false, onlineMax: null, localMax: null, campaign: false, dropIn: false, splitScreen: false };

function setIgdb(db: Db, appid: number, row: { hastily?: number; normally?: number; completely?: number; coop?: Partial<IgdbCoop> }) {
  db.prepare("INSERT INTO igdb VALUES (?, ?, ?, ?, ?, 7, ?, 1)").run(
    appid,
    appid + 1000,
    row.hastily ?? null,
    row.normally ?? null,
    row.completely ?? null,
    row.coop ? JSON.stringify({ ...NO_COOP, ...row.coop }) : null,
  );
}

const ids = (db: Db, f = {}) => buildPool(db, STEAM_ID, f).games.map((g) => g.appid);

// --- Client ---

test("IGDB errors never include the credentials or the token", async () => {
  const clean = (err: Error) => [ID, SECRET, TOKEN].every((s) => !err.message.includes(s));
  mock.method(globalThis, "fetch", async () => json({ message: `bad ${SECRET}` }, 403));
  await assert.rejects(new IgdbClient(ID, SECRET, FAST).all("games", "id", "id = 1"), (e: Error) => clean(e) && /check IGDB_CLIENT_ID/.test(e.message));
  mock.restoreAll();
  mock.method(globalThis, "fetch", async () => {
    throw new TypeError(`fetch failed ${SECRET} ${TOKEN}`);
  });
  await assert.rejects(new IgdbClient(ID, SECRET, FAST).all("games", "id", "id = 1"), clean);
  mock.restoreAll();
  mockIgdb(() => json({ message: TOKEN }, 500));
  await assert.rejects(new IgdbClient(ID, SECRET, FAST).all("games", "id", "id = 1"), (e: Error) => clean(e) && /HTTP 500/.test(e.message));
});

test("client: a dropped token logs in again once, a rate limit waits, pages are followed", async () => {
  let n = 0;
  const calls = mockIgdb((_e, body) => {
    n++;
    if (n === 1) return json([], 401);
    if (n === 2) return json([], 429);
    return json(body.includes("offset 0;") ? Array.from({ length: IGDB_PAGE }, (_, id) => ({ id })) : [{ id: IGDB_PAGE }]);
  });
  const rows = await new IgdbClient(ID, SECRET, FAST).all("games", "id", "id > 0");
  assert.equal(rows.length, IGDB_PAGE + 1);
  assert.deepEqual(calls.map((c) => c.endpoint), ["login", "games", "login", "games", "games", "games"]);
  mock.restoreAll();
  mockIgdb(() => json([], 401));
  await assert.rejects(new IgdbClient(ID, SECRET, FAST).all("games", "id", "id > 0"), /HTTP 401/);
});

// --- Crawl ---

test("crawl: matches by Steam app ID, stores times and PC co-op, remembers misses, then has nothing to do", async () => {
  const db = library();
  db.prepare("UPDATE apps SET type = 'dlc' WHERE appid = 6").run();
  const calls = mockIgdb((endpoint) => {
    if (endpoint === "external_games") {
      return json([
        { id: 1, game: 90, uid: "1" },
        { id: 2, game: 70, uid: "1" },
        { id: 3, game: 80, uid: "2" },
        { id: 4, uid: "3" },
      ]);
    }
    if (endpoint === "game_time_to_beats") return json([{ id: 1, game_id: 70, hastily: 3600, normally: 7200, count: 3 }]);
    return json([
      { id: 1, game: 80, platform: 9, onlinecoop: true, onlinecoopmax: 8 },
      { id: 2, game: 80, platform: 6, onlinecoop: true, onlinecoopmax: 4, offlinecoopmax: 0 },
    ]);
  });
  const opts = { ...FAST, now: () => 1000 };
  assert.deepEqual(await crawlIgdb(db, ID, SECRET, opts), { fetched: 5, matched: 2, times: 1, coop: 1 });
  assert.ok(calls[1].body.includes('uid = ("1","2","3","4","5")'));
  const rows = db.prepare("SELECT appid, igdb_id, normally, coop_json FROM igdb ORDER BY appid").all() as Record<string, unknown>[];
  assert.deepEqual(rows.map((r) => [r.appid, r.igdb_id, r.normally]), [[1, 70, 7200], [2, 80, null], [3, null, null], [4, null, null], [5, null, null]]);
  assert.equal((JSON.parse(rows[1].coop_json as string) as IgdbCoop).onlineMax, 4);

  const before = calls.length;
  assert.equal((await crawlIgdb(db, ID, SECRET, opts)).fetched, 0);
  assert.equal(calls.length, before);
  assert.equal((await crawlIgdb(db, ID, SECRET, { ...FAST, now: () => 1000 + 31 * 86400 })).fetched, 5);
});

test("crawl: a failure part way through a batch stores none of it", async () => {
  const db = library();
  mockIgdb((endpoint) => (endpoint === "external_games" ? json([{ id: 1, game: 70, uid: "1" }]) : json([], 500)));
  await assert.rejects(crawlIgdb(db, ID, SECRET, FAST), /HTTP 500/);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM igdb").get() as { n: number }).n, 0);
});

// --- Co-op ---

test("co-op records: PC over consoles, console-only ignored, blank counts unknown", () => {
  assert.equal(coopFromModes([]), null);
  assert.equal(coopFromModes([{ id: 1, game: 1, platform: 9, onlinecoop: true }]), null);
  const c = coopFromModes([
    { id: 1, game: 1, platform: 6, onlinecoop: true, onlinecoopmax: 0, offlinecoop: true, offlinecoopmax: 2 },
    { id: 2, game: 1, platform: 9, onlinecoop: true, onlinecoopmax: 4, dropin: true },
  ]);
  assert.deepEqual(c, { ...NO_COOP, online: true, local: true, localMax: 2 });
  assert.equal(coopFromModes([{ id: 1, game: 1, onlinecoop: true, onlinecoopmax: 3 }])?.onlineMax, 3);
});

test("co-op: Steam decides whether and which kind, IGDB adds details and fills gaps", () => {
  const igdb = { ...NO_COOP, online: true, local: true, onlineMax: 4, localMax: 2, campaign: true };
  assert.equal(mergeCoop([1, 2], igdb), null);
  assert.equal(mergeCoop(null, null), null);
  const steam = mergeCoop([9, 38], igdb);
  assert.deepEqual([steam?.types, steam?.onlineMax, steam?.localMax, steam?.campaign], [["online"], 4, null, true]);
  assert.deepEqual(mergeCoop([9], igdb)?.types, ["online", "local"]);
  assert.deepEqual(mergeCoop([9], null)?.types, []);
  assert.deepEqual(mergeCoop(null, igdb)?.types, ["online", "local"]);
});

test("co-op filter: kind and group size; an unknown count passes for two only", () => {
  const coop = mergeCoop([9, 38, 39], { ...NO_COOP, onlineMax: 4 });
  assert.ok(coopMatches(coop, "any", 4));
  assert.ok(coopMatches(coop, "online", 4));
  assert.ok(!coopMatches(coop, "online", 5));
  assert.ok(coopMatches(coop, "local"));
  assert.ok(!coopMatches(coop, "local", 3));
  assert.ok(!coopMatches(coop, "lan"));
  assert.ok(!coopMatches(null, "any"));
});

test("times over 1,000 hours count as unknown, and don't fall back to the rushed time", () => {
  const h = (n: number | null) => n && n * 3600;
  const row = (hastily: number | null, normally: number | null, completely: number | null) => ({
    hastily: h(hastily), normally: h(normally), completely: h(completely), submissions: 7, coop_json: null,
  });
  assert.equal(filterTime(row(9, 33501, 41)), null);
  assert.equal(filterTime(row(9, null, null)), 9 * 3600);
  assert.equal(filterTime(row(null, 1000, null)), 1000 * 3600);
  assert.deepEqual(gameTime(row(126, 132, 5225)), { rushed: 126 * 3600, normal: 132 * 3600, complete: null, submissions: 7 });
  assert.equal(gameTime(row(8716, 12334, 83350)), null);
});

// --- Pool ---

test("pool: max time uses the normal time, then the rushed one, and counts games without either", () => {
  const db = library();
  setIgdb(db, 1, { normally: 5 * 3600 });
  setIgdb(db, 2, { hastily: 4 * 3600, normally: 9 * 3600 });
  setIgdb(db, 3, { hastily: 4 * 3600 });
  setIgdb(db, 4, { completely: 3600 });
  assert.deepEqual(ids(db, { maxHours: 5 }), [1, 3]);
  assert.equal(buildPool(db, STEAM_ID, { maxHours: 5 }).noTime, 3);
  assert.deepEqual(ids(db, { maxHours: 5, unknownTime: true }), [1, 3, 4, 5, 6]);
  assert.deepEqual(ids(db), [1, 2, 3, 4, 5, 6]);
});

test("pool: co-op filters work from Steam alone, and by group size with IGDB; the spin records them", () => {
  const db = library({ 1: [2, 9, 38], 2: [2, 9, 39], 3: [9], 4: null });
  assert.deepEqual(ids(db, { coop: "any" }), [1, 2, 3]);
  assert.deepEqual(ids(db, { coop: "online" }), [1]);
  assert.deepEqual(ids(db, { coop: "any", players: 4 }), []);
  setIgdb(db, 1, { coop: { online: true, onlineMax: 4 } });
  setIgdb(db, 4, { coop: { online: true, onlineMax: 2 } });
  assert.deepEqual(ids(db, { coop: "online" }), [1, 4]);
  assert.deepEqual(ids(db, { coop: "any", players: 4 }), [1]);
  assert.equal(spin(db, STEAM_ID, { coop: "online", players: 4 })?.game.appid, 1);
  assert.deepEqual(history(db, STEAM_ID)[0].filters, { coop: "online", players: 4 });
});

test("the library's filters in the browser match the spin pool's on the server", () => {
  const db = library({ 1: [2, 9, 38], 2: [9, 39], 3: [9], 4: null, 5: [2, 9, 38, 48] });
  setIgdb(db, 1, { normally: 5 * 3600, coop: { online: true, onlineMax: 4 } });
  setIgdb(db, 2, { hastily: 11 * 3600, coop: { local: true, localMax: 3 } });
  setIgdb(db, 3, { hastily: 3600, normally: 5000 * 3600 });
  setIgdb(db, 4, { normally: 10 * 3600, coop: { online: true, local: true, onlineMax: 8, localMax: 2 } });
  const set = db.prepare("UPDATE apps SET deck_compat = ?, tag_ids_json = ? WHERE appid = ?");
  [[3, [1, 2]], [2, [1]], [1, [2]], [0, []], [null, [1, 2, 3]], [3, [3]]].forEach(([deck, tags], i) => set.run(deck as number | null, JSON.stringify(tags), i + 1));
  const { games } = libraryListing(db, STEAM_ID, () => ({ capsule: null, header: null }));
  let checked = 0;
  for (const maxHours of [undefined, 5, 10, 20])
    for (const unknownTime of [false, true])
      for (const coop of [undefined, "any", "online", "local", "lan"] as const)
        for (const players of [undefined, 3, 4])
          for (const deck of [undefined, "verified", "playable"] as const)
            for (const tags of [[], [1], [1, 2]])
              for (const tagMode of ["any", "all"] as const) {
                const f = { maxHours, unknownTime, coop, players, deck, tags, tagMode };
                const mine = games.filter((g) => matchesTime(g, f) && matchesCoop(g, f) && matchesDeck(g, f) && matchesTags(g, f)).map((g) => g.appid);
                assert.deepEqual(mine.sort((a, b) => a - b), ids(db, f), JSON.stringify(f));
                checked++;
              }
  assert.equal(checked, 2160);
});

test("API: game page facts, pool filters from the query string, and bad values ignored", async () => {
  const db = library({ 1: [9, 38] });
  setIgdb(db, 1, { normally: 7200, coop: { online: true, onlineMax: 4 } });
  db.prepare("UPDATE apps SET store_fetched_at = 1").run();
  const app = await buildApp(loadConfig({ STEAM_ID }), db);
  const get = async (url: string) => (await app.inject({ url })).json();
  const game = await get("/api/games/1");
  assert.deepEqual(game.time, { rushed: null, normal: 7200, complete: null, submissions: 7 });
  assert.deepEqual([game.coop.types, game.coop.onlineMax], [["online"], 4]);
  assert.deepEqual([(await get("/api/games/2")).time, (await get("/api/games/2")).coop], [null, null]);
  db.prepare("UPDATE apps SET items_json = ? WHERE appid = 1").run(
    JSON.stringify({ appid: 1, reviews: { summary_filtered: { review_count: 40, percent_positive: 85, review_score_label: "Very Positive" } } }),
  );
  db.prepare("UPDATE apps SET items_json = ? WHERE appid = 2").run(JSON.stringify({ appid: 2, reviews: { summary_filtered: { review_count: 0, percent_positive: 0 } } }));
  const { games } = await get("/api/library");
  const reviews = { percent: 85, count: 40, label: "Very Positive" };
  assert.deepEqual([games[0].time, games[0].reviews], [{ seconds: 7200, submissions: 7 }, reviews]);
  assert.deepEqual([games[1].time, games[1].reviews], [null, null]);
  assert.deepEqual((await get("/api/games/1")).reviews, reviews);
  const pool = await get("/api/pool?maxHours=5&coop=online&players=4");
  assert.deepEqual([pool.count, pool.noTime, pool.igdb], [1, 0, true]);
  assert.equal((await get("/api/pool?maxHours=5")).noTime, 5);
  assert.equal((await get("/api/pool?maxHours=-1&coop=nope&players=x")).count, 6);
  assert.equal((await get("/api/health")).igdbConfigured, false);
  await app.close();
});
