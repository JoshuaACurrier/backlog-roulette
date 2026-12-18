import { afterEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDb, replaceCollections, type Db } from "../src/db.js";
import { getOwnedGames, SteamApiError } from "../src/steam/api.js";
import { storeOwnedGames } from "../src/sync/owned.js";
import { crawlAppDetails, crawlStoreItems } from "../src/sync/store.js";
import { compileFilter, evaluateDynamic, type AppFacts } from "../src/steam/dynamic.js";
import { backupDatabase, BACKUP_PATTERN } from "../src/backup.js";
import { JobRunner, msUntilHour } from "../src/sync/scheduler.js";
import { makeNotifier } from "../src/notify.js";
import { listCollections, libraryProgress } from "../src/library.js";

const STEAM_ID = "76561197960278073";
const KEY = "0123456789ABCDEF0123456789ABCDEF";

afterEach(() => mock.restoreAll());

type Handler = (url: URL) => Response | Promise<Response>;
function mockFetch(handler: Handler) {
  return mock.method(globalThis, "fetch", async (input: string | URL | Request) =>
    handler(new URL(typeof input === "string" || input instanceof URL ? input : input.url)),
  );
}
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function ownedDb(appids: number[], playtime: (id: number) => number = () => 0): Db {
  const db = openDb(":memory:");
  storeOwnedGames(
    db,
    STEAM_ID,
    appids.map((appid) => ({ appid, name: `Game ${appid}`, playtime_forever: playtime(appid) })),
  );
  return db;
}

// --- Steam client errors ---

test("Steam errors never include the API key, for HTTP errors and network failures", async () => {
  mockFetch(() => new Response("nope", { status: 500 }));
  await assert.rejects(getOwnedGames(KEY, STEAM_ID), (err: Error) => {
    assert.ok(err instanceof SteamApiError);
    assert.ok(!err.message.includes(KEY));
    return true;
  });
  mock.restoreAll();
  mockFetch(() => {
    throw new TypeError(`fetch failed for https://api.steampowered.com/x?key=${KEY}`);
  });
  await assert.rejects(getOwnedGames(KEY, STEAM_ID), (err: Error) => !err.message.includes(KEY));
});

test("a private profile (empty response) is an error, not an empty library", async () => {
  mockFetch(() => json({ response: {} }));
  await assert.rejects(getOwnedGames(KEY, STEAM_ID), /Game details to Public/);
});

// --- Owned games ---

test("owned-games sync adds, updates and removes, but never wipes on an empty list", () => {
  const db = ownedDb([1, 2, 3]);
  const later = Math.floor(Date.now() / 1000) + 10;
  const r = storeOwnedGames(db, STEAM_ID, [{ appid: 1, name: "One", playtime_forever: 30 }, { appid: 4, name: "Four", playtime_forever: 0 }], later);
  assert.deepEqual(r, { owned: 2, added: 1, removed: 2, played: 30 });
  const rows = db.prepare("SELECT appid, playtime_minutes FROM owned_games ORDER BY appid").all();
  assert.deepEqual(rows.map((x) => ({ ...x })), [
    { appid: 1, playtime_minutes: 30 },
    { appid: 4, playtime_minutes: 0 },
  ]);
  const empty = storeOwnedGames(db, STEAM_ID, [], later + 10);
  assert.equal(empty.removed, 0);
  assert.equal(libraryProgress(db, STEAM_ID).owned, 2);
});

// --- Store crawl ---

test("store crawl: batches of 50, stores type/tags/categories, marks missing apps, resumes", async () => {
  const ids = Array.from({ length: 120 }, (_, i) => i + 1);
  const db = ownedDb(ids);
  const batches: number[] = [];
  mockFetch((url) => {
    const input = JSON.parse(url.searchParams.get("input_json")!);
    const asked: number[] = input.ids.map((x: { appid: number }) => x.appid);
    batches.push(asked.length);
    return json({
      response: {
        store_items: asked
          .filter((id) => id !== 7) // 7 is delisted
          .map((id) => ({
            appid: id,
            success: 1,
            type: id === 8 ? 4 : 0,
            tagids: [1625],
            categories: { supported_player_categoryids: [2], feature_categoryids: [22] },
            best_purchase_option: { formatted_final_price: "$1" },
            platforms: { windows: true, steam_deck_compat_category: id === 9 ? 3 : 0 },
          })),
      },
    });
  });
  const r = await crawlStoreItems(db, { delayMs: 0 });
  assert.equal(r.fetched, 120);
  assert.deepEqual(batches, [50, 50, 20]);
  const app = (id: number) => db.prepare("SELECT * FROM apps WHERE appid = ?").get(id) as Record<string, unknown>;
  assert.equal(app(1).type, "game");
  assert.equal(app(8).type, "dlc");
  assert.equal(app(1).category_ids_json, "[2,22]");
  assert.ok(!String(app(1).items_json).includes("formatted_final_price"));
  assert.equal(app(7).type, null);
  assert.ok(app(7).items_fetched_at);
  assert.equal(app(9).deck_compat, 3);
  assert.equal(app(1).deck_compat, 0);
  assert.equal(app(7).deck_compat, null);
  assert.deepEqual(libraryProgress(db, STEAM_ID).storeItems, { done: 120, total: 120 });

  assert.equal((await crawlStoreItems(db, { delayMs: 0 })).fetched, 0, "a second run has nothing to do");
});

test("store crawl waits and retries when rate limited", async () => {
  const db = ownedDb([1]);
  let calls = 0;
  mockFetch(() => (++calls === 1 ? new Response("", { status: 429 }) : json({ response: { store_items: [{ appid: 1, success: 1, type: 0 }] } })));
  await crawlStoreItems(db, { delayMs: 0, backoffMs: 1 });
  assert.equal(calls, 2);
});

test("shutdown aborts a crawl that is waiting out a rate limit, at once", async () => {
  const db = ownedDb([1]);
  db.prepare("UPDATE apps SET items_fetched_at = 1, type = 'game'").run();
  mockFetch(() => new Response("", { status: 429 }));
  const controller = new AbortController();
  const started = Date.now();
  setTimeout(() => controller.abort(new Error("shutting down")), 30);
  await assert.rejects(crawlAppDetails(db, { signal: controller.signal, backoffMs: 60_000 }), /shutting down/);
  assert.ok(Date.now() - started < 2000);
});

test("details crawl: games only, unplayed first, and a delisted page keeps old details", async () => {
  const db = ownedDb([1, 2, 3], (id) => (id === 1 ? 50 : 0));
  const now = Math.floor(Date.now() / 1000);
  db.prepare("UPDATE apps SET items_fetched_at = ?, type = 'game'").run(now);
  db.prepare("UPDATE apps SET type = 'dlc' WHERE appid = 3").run();
  db.prepare("UPDATE apps SET store_json = '{\"old\":true}' WHERE appid = 1").run();
  const order: number[] = [];
  mockFetch((url) => {
    const id = Number(url.searchParams.get("appids"));
    order.push(id);
    return json({ [id]: id === 1 ? { success: false } : { success: true, data: { type: "game", short_description: "hi", detailed_description: "<big>" } } });
  });
  await crawlAppDetails(db, { delayMs: 0 });
  assert.deepEqual(order, [2, 1]);
  const store = (id: number) => (db.prepare("SELECT store_json FROM apps WHERE appid = ?").get(id) as { store_json: string }).store_json;
  assert.equal(store(1), '{"old":true}');
  assert.equal(JSON.parse(store(2)).short_description, "hi");
  assert.equal(JSON.parse(store(2)).detailed_description, undefined);
});

// --- Dynamic collections ---

const facts: AppFacts[] = [
  { appid: 1, name: "Jumpy", playtimeMinutes: 0, tagIds: [1625], categoryIds: [2] },
  { appid: 2, name: "Scary Co-op", playtimeMinutes: 10, tagIds: [1667], categoryIds: [1, 9] },
  { appid: 3, name: "Scary Solo", playtimeMinutes: 0, tagIds: [1667, 3978], categoryIds: [2] },
];
const groups = (set: Record<number, { o: number[]; any?: boolean }>) => ({
  nFormatVersion: 2,
  strSearchText: "",
  filterGroups: Array.from({ length: 9 }, (_, i) => ({ rgOptions: set[i]?.o ?? [], bAcceptUnion: set[i]?.any ?? false })),
});
const members = (spec: unknown, added: number[] = [], removed: number[] = []) => {
  const r = evaluateDynamic(spec, added, removed, facts);
  return r.members ? [...r.members].sort() : r.reason;
};

test("dynamic: tags, play state, features, any/all, search text", () => {
  assert.deepEqual(members(groups({ 4: { o: [1667] } })), [2, 3]);
  assert.deepEqual(members(groups({ 4: { o: [1667, 3978] } })), [3]);
  assert.deepEqual(members(groups({ 4: { o: [1625, 3978], any: true } })), [1, 3]);
  assert.deepEqual(members(groups({ 1: { o: [4] } })), [1, 3]);
  assert.deepEqual(members(groups({ 2: { o: [9] } })), [2]);
  assert.deepEqual(members(groups({ 2: { o: [7] }, 4: { o: [1667] } })), [3]);
  assert.deepEqual(members({ ...groups({}), strSearchText: "scary" }), [2, 3]);
});

test("dynamic: added/removed override the filter, and unknown groups aren't guessed", () => {
  assert.deepEqual(members(groups({ 4: { o: [1667] } }), [1, 999], [2]), [1, 3]);
  assert.match(String(members(groups({ 6: { o: [1] } }))), /unknown filter group 6/);
  assert.match(String(members(groups({ 1: { o: [2] } }))), /unknown play state/);
  assert.match(String(members(groups({ 2: { o: [77] } }))), /unknown feature/);
  assert.equal(compileFilter(null).evaluable, false);
});

test("collection counts: dynamic ones are evaluated and leave out Hidden games", () => {
  const db = ownedDb([1, 2, 3]);
  const set = db.prepare("UPDATE apps SET tag_ids_json = ?, category_ids_json = ?, items_fetched_at = 1 WHERE appid = ?");
  for (const f of facts) set.run(JSON.stringify(f.tagIds), JSON.stringify(f.categoryIds), f.appid);
  replaceCollections(db, STEAM_ID, [
    { id: "hidden", name: "Hidden", kind: "manual", added: [3], removed: [], filterSpec: null, builtin: true },
    { id: "uc-h", name: "Horror", kind: "dynamic", added: [], removed: [], filterSpec: groups({ 4: { o: [1667] } }), builtin: false },
    { id: "uc-x", name: "Odd", kind: "dynamic", added: [], removed: [], filterSpec: groups({ 7: { o: [1] } }), builtin: false },
  ]);
  const byName = Object.fromEntries(listCollections(db, STEAM_ID).map((c) => [c.name, c]));
  assert.equal(byName.Horror.count, 1);
  assert.equal(byName.Horror.note, undefined);
  assert.equal(byName.Odd.count, null);
  assert.match(byName.Odd.note!, /unknown filter group 7/);
});

// --- Backups, alerts, schedule ---

test("backups: atomic rename, only finished files match the copy pattern, keeps N", () => {
  const db = ownedDb([1, 2]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "br-backup-"));
  for (let day = 1; day <= 4; day++) backupDatabase(db, dir, 2, new Date(2026, 0, day, 4));
  assert.deepEqual(fs.readdirSync(dir).sort(), ["backlog-20260103.db", "backlog-20260104.db"]);
  assert.ok(!BACKUP_PATTERN.test(".backlog-20260104.tmp"));
  const copy = openDb(path.join(dir, "backlog-20260104.db"));
  assert.equal((copy.prepare("SELECT COUNT(*) AS n FROM owned_games").get() as { n: number }).n, 2);
  copy.close();
});

test("alerts: one per failure streak, then one recovery message", async () => {
  const db = openDb(":memory:");
  const sent: string[] = [];
  const jobs = new JobRunner(db, async (m) => void sent.push(m));
  const fail = () => {
    throw new SteamApiError("IPlayerService/GetOwnedGames/v1/", 500);
  };
  await jobs.run("owned", fail);
  await jobs.run("owned", fail);
  await jobs.run("owned", () => ({ owned: 1 }));
  await jobs.run("owned", () => ({ owned: 1 }));
  assert.equal(sent.length, 2);
  assert.match(sent[0], /owned failed: Steam IPlayerService.* HTTP 500/);
  assert.match(sent[1], /working again/);
});

test("nightly timer: next occurrence of the hour in local time", () => {
  const at = (h: number, m = 0) => new Date(2026, 5, 1, h, m);
  assert.equal(msUntilHour(4, at(3, 30)), 30 * 60_000);
  assert.equal(msUntilHour(4, at(4, 0)), 24 * 3600_000);
  assert.equal(msUntilHour(4, at(5)), 23 * 3600_000);
});

test("alerts: NOTIFY_URL (it may carry an access token) never reaches the log", async () => {
  const url = "https://ntfy.example/topic?auth=SECRET-NTFY-TOKEN";
  const logged: string[] = [];
  const notify = makeNotifier(url, (m) => logged.push(m));
  mockFetch(() => new Response("denied", { status: 403 }));
  await notify("test");
  mock.restoreAll();
  mockFetch(() => {
    throw new TypeError(`fetch failed: ${url}`);
  });
  await notify("test");
  assert.equal(logged.length, 2);
  for (const line of logged) {
    assert.ok(!line.includes("SECRET-NTFY-TOKEN") && !line.includes("ntfy.example"), line);
  }
});

test("the job runner reports the job running now, and clears it after success or failure", async () => {
  const jobs = new JobRunner(openDb(":memory:"), async () => {});
  let seen: string | null = null;
  await jobs.run("images", () => {
    seen = jobs.current;
    return {};
  });
  assert.equal(seen, "images");
  assert.equal(jobs.current, null);
  await jobs.run("owned", () => {
    throw new Error("boom");
  });
  assert.equal(jobs.current, null);
});
