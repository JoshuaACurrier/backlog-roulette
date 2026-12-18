import { afterEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDb, replaceCollections, type Db } from "../src/db.js";
import { storeOwnedGames } from "../src/sync/owned.js";
import { achievementIconCandidates, ImageCache, imageCandidates, imageVersions, prefillCapsules } from "../src/images.js";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { htmlToText } from "../src/library.js";

const STEAM_ID = "76561197960278073";
const CDN = "https://shared.akamai.steamstatic.com/store_item_assets/";

afterEach(() => mock.restoreAll());

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "br-img-"));
}

/** A library of `n` games with hashed asset paths, like GetItems returns. */
function libraryDb(n: number): Db {
  const db = openDb(":memory:");
  const ids = Array.from({ length: n }, (_, i) => i + 1);
  storeOwnedGames(db, STEAM_ID, ids.map((appid) => ({ appid, name: `Game ${appid}`, playtime_forever: appid % 2 ? 0 : 60 })));
  const set = db.prepare("UPDATE apps SET type = 'game', items_json = ?, items_fetched_at = 1, tag_ids_json = '[1625]' WHERE appid = ?");
  for (const appid of ids) {
    set.run(
      JSON.stringify({
        appid,
        release: { steam_release_date: 1_600_000_000 },
        assets: {
          asset_url_format: `steam/apps/${appid}/\${FILENAME}?t=1`,
          library_capsule: `abc${appid}/library_600x900.jpg`,
          header: "header.jpg",
        },
      }),
      appid,
    );
  }
  return db;
}

/** Fake CDN: serves a JPEG body named after the path, 404 for "missing" paths. */
function mockCdn(opts: { delayMs?: number; contentType?: string } = {}) {
  return mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
    if (url.includes("library_hero") || url.includes("missing")) return new Response("no", { status: 404 });
    return new Response(Buffer.alloc(1000, 7), { status: 200, headers: { "content-type": opts.contentType ?? "image/jpeg" } });
  });
}

test("image URLs: hashed asset paths, legacy fallbacks, and the hero falls back to the header", () => {
  const items = JSON.stringify({ assets: { asset_url_format: "steam/apps/9/${FILENAME}?t=5", library_capsule: "h1/library_600x900.jpg", header: "header.jpg" } });
  assert.deepEqual(imageCandidates(9, "capsule", { items_json: items, store_json: null }), [`${CDN}steam/apps/9/h1/library_600x900.jpg?t=5`]);
  assert.deepEqual(imageCandidates(9, "hero", { items_json: items, store_json: null }), [`${CDN}steam/apps/9/header.jpg?t=5`]);
  assert.deepEqual(imageCandidates(9, "hero", { items_json: null, store_json: null }), [
    `${CDN}steam/apps/9/library_hero.jpg`,
    `${CDN}steam/apps/9/header.jpg`,
  ]);
  const v1 = imageVersions(9, items).capsule;
  const v2 = imageVersions(9, items.replace("t=5", "t=6")).capsule;
  assert.ok(v1 && v2 && v1 !== v2, "new artwork gets a new version");
});

test("cache: fetched once, then served from disk; concurrent requests share one fetch", async () => {
  const db = libraryDb(1);
  const cache = new ImageCache(db, tempDir(), 10_000_000);
  const fetchMock = mockCdn({ delayMs: 20 });
  const [a, b] = await Promise.all([cache.get(1, "capsule"), cache.get(1, "capsule")]);
  assert.equal(fetchMock.mock.callCount(), 1);
  assert.ok(a && b && fs.existsSync(a.file));
  assert.equal(a.contentType, "image/jpeg");
  await cache.get(1, "capsule");
  assert.equal(fetchMock.mock.callCount(), 1, "the second view comes from disk");
  assert.equal(cache.stats().images, 1);
});

test("cache: images Steam doesn't have are remembered, not fetched on every view", async () => {
  const db = libraryDb(1);
  db.prepare("UPDATE apps SET items_json = NULL WHERE appid = 1").run();
  const cache = new ImageCache(db, tempDir(), 10_000_000);
  const fetchMock = mockCdn();
  // Legacy hero then header: hero 404s, header exists.
  assert.ok(await cache.get(1, "hero"));
  assert.equal(fetchMock.mock.callCount(), 2);
  mock.restoreAll();
  const missing = mock.method(globalThis, "fetch", async () => new Response("", { status: 404 }));
  assert.equal(await cache.get(1, "shot", 0), null, "no screenshots without a store page");
  db.prepare("UPDATE apps SET store_json = ? WHERE appid = 1").run(JSON.stringify({ screenshots: [{ path_thumbnail: `${CDN}missing.jpg` }] }));
  assert.equal(await cache.get(1, "shot", 0), null);
  assert.equal(await cache.get(1, "shot", 0), null);
  assert.equal(missing.mock.callCount(), 1);
});

test("cache: non-image responses and foreign hosts are refused", async () => {
  const db = libraryDb(1);
  const cache = new ImageCache(db, tempDir(), 10_000_000);
  mockCdn({ contentType: "text/html" });
  assert.equal(await cache.get(1, "capsule"), null);
  db.prepare("UPDATE apps SET store_json = ? WHERE appid = 1").run(JSON.stringify({ screenshots: [{ path_thumbnail: "https://evil.example/x.jpg" }] }));
  mock.restoreAll();
  const fetchMock = mockCdn();
  assert.equal(await cache.get(1, "shot", 0), null);
  assert.equal(fetchMock.mock.callCount(), 0);
});

test("cache: a screenshot's thumbnail and full size are cached separately", async () => {
  const db = libraryDb(1);
  const cache = new ImageCache(db, tempDir(), 10_000_000);
  db.prepare("UPDATE apps SET store_json = ? WHERE appid = 1").run(
    JSON.stringify({ screenshots: [{ path_thumbnail: `${CDN}t.jpg`, path_full: `${CDN}f.jpg` }] }),
  );
  const fetchMock = mockCdn();
  const thumb = await cache.get(1, "shot", 0);
  const full = await cache.get(1, "shotfull", 0);
  assert.ok(thumb && full);
  assert.notEqual(thumb.file, full.file);
  assert.deepEqual(
    fetchMock.mock.calls.map((c) => String(c.arguments[0])),
    [`${CDN}t.jpg`, `${CDN}f.jpg`],
  );
  assert.ok(await cache.get(1, "shotfull", 0));
  assert.equal(fetchMock.mock.callCount(), 2, "the second view comes from disk");
  assert.equal(await cache.get(1, "shotfull", 1), null, "no such screenshot");
});

test("cache: past the cap, least recently viewed images are removed", async () => {
  const db = libraryDb(5);
  const dir = tempDir();
  const cache = new ImageCache(db, dir, 3500); // room for three 1000-byte images
  mockCdn();
  for (let id = 1; id <= 5; id++) {
    await cache.get(id, "capsule");
    db.prepare("UPDATE image_cache SET last_access = ? WHERE appid = ?").run(id, id);
  }
  assert.ok(cache.totalBytes() <= 3500);
  const kept = (db.prepare("SELECT appid FROM image_cache ORDER BY appid").all() as { appid: number }[]).map((r) => r.appid);
  assert.ok(kept.includes(5) && !kept.includes(1), `kept ${kept}`);
  const files = fs.readdirSync(dir, { recursive: true }).filter((f) => String(f).endsWith(".jpg"));
  assert.equal(files.length, kept.length, "evicted files are deleted from disk");
});

test("prefill: grid art for every playable game, unplayed first, stopping at 80% of the cap", async () => {
  const db = libraryDb(10);
  db.prepare("UPDATE apps SET type = 'dlc' WHERE appid = 10").run();
  const fetchMock = mockCdn();
  const r = await prefillCapsules(new ImageCache(db, tempDir(), 100_000_000), db, STEAM_ID);
  assert.deepEqual(r, { fetched: 9, missing: 0, stoppedAtCap: false });
  const firstUrl = String(fetchMock.mock.calls[0].arguments[0]);
  assert.match(firstUrl, /apps\/1\//, "an unplayed game comes first");

  // 1000-byte images, cap 4000: it stops once more than 3200 bytes are cached.
  const smallDb = libraryDb(10);
  const small = await prefillCapsules(new ImageCache(smallDb, tempDir(), 4000), smallDb, STEAM_ID);
  assert.deepEqual(small, { fetched: 4, missing: 0, stoppedAtCap: true });
});

test("routes: library listing, game page, and images with cache headers", async () => {
  const db = libraryDb(3);
  replaceCollections(db, STEAM_ID, [
    { id: "hidden", name: "Hidden", kind: "manual", added: [3], removed: [], filterSpec: null, builtin: true },
    {
      id: "uc-p",
      name: "Platformers",
      kind: "dynamic",
      added: [],
      removed: [],
      filterSpec: { filterGroups: [{ rgOptions: [] }, { rgOptions: [] }, { rgOptions: [] }, { rgOptions: [] }, { rgOptions: [1625] }] },
      builtin: false,
    },
  ]);
  db.prepare("INSERT INTO tags (tagid, name) VALUES (1625, 'Platformer'), (9999, 'Unused')").run();
  db.prepare("UPDATE apps SET store_json = ?, store_fetched_at = 1 WHERE appid = 1").run(
    JSON.stringify({ short_description: "Jump &amp; run", about_the_game: "<p>Line one<br>Line <b>two</b></p>", screenshots: [{ path_thumbnail: `${CDN}s.jpg`, path_full: `${CDN}s-full.jpg` }] }),
  );
  const config = loadConfig({ STEAM_ID, DATA_DIR: tempDir() });
  const app = await buildApp(config, db, { webRoot: "does-not-exist" });
  mockCdn();

  const lib = (await app.inject({ method: "GET", url: "/api/library" })).json();
  assert.equal(lib.games.length, 3);
  assert.deepEqual(lib.tags, { 1625: "Platformer" });
  assert.equal(lib.games[0].release, 1_600_000_000);
  assert.ok(lib.games[0].img.capsule);
  const byId = Object.fromEntries(lib.collections.map((c: { id: string }) => [c.id, c]));
  assert.deepEqual(byId.hidden.members, [3]);
  assert.deepEqual(byId["uc-p"].members.sort(), [1, 2, 3]);

  const game = (await app.inject({ method: "GET", url: "/api/games/1" })).json();
  assert.equal(game.shortDescription, "Jump & run");
  assert.equal(game.about, "Line one\nLine two");
  assert.deepEqual(game.tags, [{ id: 1625, name: "Platformer" }]);
  assert.deepEqual(game.collections, [{ id: "uc-p", name: "Platformers" }]);
  assert.deepEqual(game.screenshots, [{ index: 0, full: `${CDN}s-full.jpg` }]);
  assert.equal((await app.inject({ method: "GET", url: "/api/games/999" })).statusCode, 404);

  const v = lib.games[0].img.capsule;
  const img = await app.inject({ method: "GET", url: `/api/img/1/capsule?v=${v}` });
  assert.equal(img.statusCode, 200);
  assert.equal(img.headers["content-type"], "image/jpeg");
  assert.match(String(img.headers["cache-control"]), /immutable/);
  const stale = await app.inject({ method: "GET", url: "/api/img/1/capsule?v=old" });
  assert.match(String(stale.headers["cache-control"]), /max-age=86400$/);
  assert.equal((await app.inject({ method: "GET", url: "/api/img/1/shot/0" })).statusCode, 200);
  assert.equal((await app.inject({ method: "GET", url: "/api/img/1/bogus" })).statusCode, 404);
  assert.equal((await app.inject({ method: "GET", url: "/api/img/1/capsule/2" })).statusCode, 404);
});

test("store HTML becomes plain text", () => {
  assert.equal(htmlToText('<h2>Title</h2><ul><li>One</li><li>Two &quot;2&quot;</li></ul><img src="x">'), 'Title\n• One\n• Two "2"');
  assert.equal(htmlToText("a".repeat(10), 5), "aaaaa…");
});

test("achievement icons: the old community path first, then community_assets, which newer apps use", async () => {
  const old = "https://steamcdn-a.akamaihd.net/steamcommunity/public/images/apps/77/abc123.jpg";
  assert.deepEqual(achievementIconCandidates(old), [old, "https://shared.fastly.steamstatic.com/community_assets/images/apps/77/abc123.jpg"]);
  assert.deepEqual(achievementIconCandidates("https://elsewhere.steamstatic.com/x.jpg"), ["https://elsewhere.steamstatic.com/x.jpg"]);
  assert.deepEqual(achievementIconCandidates(null), []);

  const db = libraryDb(1);
  const items = [{ icon: old, iconGray: null }];
  db.prepare("INSERT INTO achievements (steamid, appid, fetched_at, data_json) VALUES (?, 1, 0, ?)").run(STEAM_ID, JSON.stringify({ has: true, items }));
  const urls: string[] = [];
  mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    urls.push(url);
    if (url.includes("akamaihd")) return new Response("no", { status: 404 });
    return new Response(Buffer.alloc(500, 7), { status: 200, headers: { "content-type": "image/jpeg" } });
  });
  const cache = new ImageCache(db, tempDir(), 10_000_000);
  assert.ok(await cache.get(1, "ach", 0));
  assert.equal(urls.length, 2);
  assert.match(urls[1], /community_assets/);
});
