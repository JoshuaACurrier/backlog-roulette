import { afterEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { buildApp, type SyncControl } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { openDb, replaceCollections, type Db } from "../src/db.js";
import { checkPrivateGames, hiddenFromFriends, openFriendsView, setGameHidden } from "../src/privacy.js";
import { findSteamProfile } from "../src/steam/api.js";
import { JobRunner, Scheduler } from "../src/sync/scheduler.js";
import { storeOwnedGames } from "../src/sync/owned.js";
import { listTiers, setTier } from "../src/tiers.js";
import { addUser, ensureOwner, identify, listUsers, PERSONAL_TABLES, recordSync, removeUser, updateUser, userByName } from "../src/users.js";

const OWNER = "76561197960278073";
const FRIEND = "76561197960278074";
const OTHER = "76561197960278075";
const KEY = "0123456789ABCDEF0123456789ABCDEF";
const TEAM = "example.cloudflareaccess.com";
const ADMIN = "admin@example.com";
const NOW = 1_800_000_000;

afterEach(() => mock.restoreAll());

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
function mockFetch(handler: (url: URL) => Response | Promise<Response>) {
  return mock.method(globalThis, "fetch", async (input: string | URL | Request) =>
    handler(new URL(typeof input === "string" || input instanceof URL ? input : input.url)),
  );
}

const env = { STEAM_ID: OWNER, STEAM_API_KEY: KEY, DATA_DIR: ".", AUTH_MODE: "cloudflare-access", CF_ACCESS_TEAM_DOMAIN: TEAM, CF_ACCESS_AUD: "aud", SYNC_TOKEN: "s3cret" };
const config = loadConfig({ ...env, ADMIN_EMAIL: "Admin@Example.com" });

function tempDb(): Db {
  const db = openDb(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "br-friends-")), "backlog.db"));
  ensureOwner(db, OWNER);
  return db;
}
const games = (...ids: number[]) => ids.map((appid) => ({ appid, name: `Game ${appid}`, playtime_forever: appid, rtime_last_played: NOW - appid }));

/** The owner has games 1 to 5: 2 is private in Steam, 3 is in Hidden, 4 is hidden here, 5 hasn't been checked. Two friends. */
function world(): Db {
  const db = tempDb();
  addUser(db, config, { steamId: FRIEND, username: "Robin", name: "Robin", email: "Robin@Example.com" });
  addUser(db, config, { steamId: OTHER, username: "sam", name: "Sam", email: "sam@example.com" });
  storeOwnedGames(db, OWNER, games(1, 2, 3, 4, 5));
  storeOwnedGames(db, FRIEND, games(1, 7));
  const mark = db.prepare("INSERT INTO game_privacy VALUES (?, ?, ?, 'steam', ?)");
  mark.run(OWNER, 1, 0, NOW);
  mark.run(OWNER, 2, 1, NOW);
  mark.run(OWNER, 3, 0, NOW);
  mark.run(OWNER, 4, 0, NOW);
  setGameHidden(db, OWNER, 4, true);
  replaceCollections(db, OWNER, [
    { id: "hidden", name: "Hidden", kind: "manual", added: [3, 1], removed: [1], filterSpec: null, builtin: true },
    { id: "uc-1", name: "Favourites", kind: "manual", added: [1, 2, 3, 4, 5], removed: [], filterSpec: null, builtin: false },
  ]);
  for (const id of [1, 2, 3, 4, 5]) setTier(db, OWNER, id, "s");
  return db;
}

async function accessApp(db: Db, cfg = config, sync?: SyncControl) {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256" };
  const app = await buildApp(cfg, db, { webRoot: "does-not-exist", accessKeys: createLocalJWKSet({ keys: [jwk] }), sync });
  const as = async (email: string | null, method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, payload?: object) => {
    const token = await new SignJWT(email ? { email } : {})
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setIssuer(`https://${TEAM}`)
      .setAudience("aud")
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(privateKey);
    return app.inject({ method, url, headers: { "cf-access-jwt-assertion": token }, ...(payload ? { payload } : {}) });
  };
  return { app, as };
}

// --- Who's who ---

test("identify: the admin and friends by email, and strangers are nobody", () => {
  const db = world();
  assert.deepEqual(identify(db, config, "ADMIN@example.com"), { admin: true, steamId: OWNER });
  assert.deepEqual(identify(db, config, "robin@EXAMPLE.com"), { admin: false, steamId: FRIEND });
  assert.equal(identify(db, config, "stranger@example.com"), null);
  assert.equal(identify(db, config, null), null);
});

test("identify: without ADMIN_EMAIL the owner alone keeps full access, but nobody is admin once there are friends", () => {
  const noAdmin = loadConfig(env);
  const alone = tempDb();
  assert.deepEqual(identify(alone, noAdmin, "anyone@example.com"), { admin: true, steamId: OWNER });
  assert.throws(() => addUser(alone, noAdmin, { steamId: FRIEND, username: "robin", email: "r@example.com" }), /ADMIN_EMAIL/);
  const db = world();
  assert.equal(identify(db, noAdmin, "anyone@example.com"), null);
  assert.deepEqual(identify(db, noAdmin, "robin@example.com"), { admin: false, steamId: FRIEND });
});

test("page names and emails are checked, and each belongs to one person", () => {
  const db = world();
  const add = (over: object) => () => addUser(db, config, { steamId: "76561197960278099", username: "new", email: "new@example.com", ...over });
  for (const username of ["", "a", "-x", "has space", "a/b", "admin", "API", "library", "é", "x".repeat(31)]) assert.throws(add({ username }), /page name/, username);
  assert.throws(add({ username: "ROBIN" }), /taken/);
  assert.throws(add({ email: "robin@example.com" }), /already uses/);
  assert.throws(add({ email: ADMIN }), /admin's/);
  assert.throws(add({ email: "nope" }), /email/);
  assert.throws(add({ email: "" }), /email/);
  assert.throws(add({ steamId: FRIEND }), /already has a page/);
  assert.throws(add({ steamId: "123" }), /Steam/);
  const robin = userByName(db, "robin")!;
  assert.equal(updateUser(db, config, robin, { username: "rob" }).email, "robin@example.com");
  assert.throws(() => updateUser(db, config, robin, { username: "sam" }), /taken/);
});

test("removing a friend deletes everything of theirs and nothing of anyone else's", () => {
  const db = world();
  // Every table keyed by Steam ID is on the list, so a new one can't be forgotten.
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[])
    .map((t) => t.name)
    .filter((t) => (db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).some((c) => c.name === "steamid"));
  assert.deepEqual([...tables].sort(), [...PERSONAL_TABLES].sort());
  setTier(db, FRIEND, 7, "a");
  removeUser(db, config, userByName(db, "robin")!);
  for (const t of tables) assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE steamid = ?`).get(FRIEND) as { n: number }).n, 0, t);
  assert.equal(listTiers(db, OWNER).length, 5);
  assert.equal(listUsers(db).length, 2);
  assert.throws(() => removeUser(db, config, userByName(db, "owner")!), /can't be removed/);
});

// --- Permissions ---

test("every personal route: a friend can only read the shared pages of someone else", async () => {
  const db = world();
  const { app, as } = await accessApp(db);
  const readable = ["/library", "/collections", "/tiers", "/stats", "/wrapped", "/games/1"];
  for (const base of ["/api/u/owner", "/api"]) {
    for (const r of readable) assert.equal((await as("robin@example.com", "GET", base + r)).statusCode, 200, base + r);
    for (const r of ["/pool", "/picks", "/marks", "/randomizer/settings", "/sync/status", "/privacy"]) {
      assert.equal((await as("robin@example.com", "GET", base + r)).statusCode, 403, base + r);
    }
    const writes: ["POST" | "PUT" | "DELETE", string][] = [
      ["POST", "/spin"], ["POST", "/bracket"], ["POST", "/bracket/winner"], ["POST", "/picks/1/outcome"], ["DELETE", "/picks"], ["DELETE", "/marks/1"],
      ["PUT", "/randomizer/settings"], ["PUT", "/tiers/1"], ["DELETE", "/tiers/1"], ["POST", "/sync"], ["POST", "/collections"], ["PUT", "/privacy/1"],
    ];
    for (const [m, r] of writes) assert.equal((await as("robin@example.com", m, base + r, m === "DELETE" ? undefined : {})).statusCode, 403, `${m} ${base}${r}`);
  }
  assert.equal(listTiers(db, OWNER).length, 5);
  // Their own page is fully theirs, and the admin's reach covers it too.
  assert.equal((await as("robin@example.com", "PUT", "/api/u/robin/tiers/7", { tier: "a" })).statusCode, 200);
  assert.equal((await as(ADMIN, "PUT", "/api/u/robin/tiers/1", { tier: "b" })).statusCode, 200);
  assert.deepEqual(listTiers(db, FRIEND).map((t) => [t.appid, t.tier]), [[7, "a"], [1, "b"]]);
  assert.equal((await as(ADMIN, "GET", "/api/u/nobody/library")).statusCode, 404);
  await app.close();
});

test("strangers and tokens without an email get nothing but /api/me and health", async () => {
  const { app, as } = await accessApp(world());
  for (const who of ["stranger@example.com", null]) {
    for (const url of ["/api/library", "/api/u/owner/library", "/api/u/robin/tiers", "/api/admin/users", "/api/img/1/capsule"]) {
      assert.equal((await as(who, "GET", url)).statusCode, 403, url);
    }
    assert.deepEqual((await as(who, "GET", "/api/me")).json(), { member: false, admin: false, username: null, people: [] });
  }
  await app.close();
});

test("admin routes are the admin's alone, and emails go to nobody else", async () => {
  const db = world();
  const { app, as } = await accessApp(db);
  for (const [m, url] of [["GET", "/api/admin/users"], ["POST", "/api/admin/users"], ["POST", "/api/admin/lookup"], ["PATCH", "/api/admin/users/robin"], ["DELETE", "/api/admin/users/sam"]] as const) {
    assert.equal((await as("robin@example.com", m, url, m === "GET" || m === "DELETE" ? undefined : {})).statusCode, 403, url);
  }
  const me = (await as("robin@example.com", "GET", "/api/me")).json();
  assert.equal(me.username, "robin");
  assert.equal(me.admin, false);
  assert.ok(!JSON.stringify(me).includes("@"));
  const list = (await as(ADMIN, "GET", "/api/admin/users")).json();
  assert.equal(list.users.length, 3);
  assert.equal(list.users.find((u: { username: string }) => u.username === "robin").games, 2);
  const made = await as(ADMIN, "POST", "/api/admin/users", { steamId: "76561197960278099", username: "kim", email: "kim@example.com" });
  assert.equal(made.statusCode, 201);
  assert.equal((await as(ADMIN, "POST", "/api/admin/users", { steamId: "76561197960278098", username: "kim", email: "k2@example.com" })).statusCode, 409);
  assert.equal((await as(ADMIN, "PATCH", "/api/admin/users/owner", { username: "alex" })).json().username, "alex");
  assert.equal((await as(ADMIN, "GET", "/api/me")).json().username, "alex");
  assert.equal((await as(ADMIN, "DELETE", "/api/admin/users/alex")).statusCode, 400);
  assert.equal((await as(ADMIN, "DELETE", "/api/admin/users/kim")).statusCode, 200);
  assert.equal((await as("kim@example.com", "GET", "/api/u/alex/library")).statusCode, 403);
  await app.close();
});

// --- Hidden games ---

test("friends never see hidden, private or unchecked games on any page; the owner sees them all", async () => {
  const db = world();
  // Hidden games in everything a page can draw on.
  const ach = JSON.stringify({ has: true, items: [{ name: "Secret", description: "", hidden: false, icon: null, achieved: true, unlockTime: Math.floor(Date.now() / 1000) - 60, percent: 1 }] });
  for (const id of [2, 3, 4, 5]) {
    db.prepare("INSERT INTO achievements VALUES (?, ?, ?, ?)").run(OWNER, id, NOW, ach);
    db.prepare("INSERT INTO play_log VALUES (?, ?, ?, 90)").run(OWNER, `${new Date().getFullYear()}-01-01`, id);
  }
  db.prepare("UPDATE apps SET items_json = json_object('release', json_object('steam_release_date', 2000000000 - appid * 100000000))").run();
  db.prepare("UPDATE owned_games SET playtime_minutes = 0 WHERE appid = 5").run();
  db.prepare("UPDATE owned_games SET last_played = ?").run(Math.floor(Date.now() / 1000) - 60);
  const { app, as } = await accessApp(db);
  const secret = /Game [2-5]\b|"appid":[2-5]\b|Secret|"id":"hidden"/;
  for (const r of ["library", "tiers", "stats", "wrapped", "collections"]) {
    const friend = await as("robin@example.com", "GET", `/api/u/owner/${r}`);
    assert.equal(friend.statusCode, 200, r);
    assert.ok(!secret.test(friend.body), `${r}: ${secret.exec(friend.body)?.[0]}`);
    assert.ok(secret.test((await as(ADMIN, "GET", `/api/u/owner/${r}`)).body), `${r} for the owner`);
  }
  const lib = (await as("robin@example.com", "GET", "/api/u/owner/library")).json();
  assert.deepEqual(lib.games.map((g: { appid: number }) => g.appid), [1]);
  assert.deepEqual(lib.collections, [{ id: "uc-1", name: "Favourites", kind: "manual", members: [1] }]);
  for (const id of [2, 3, 4, 5]) {
    assert.equal((await as("robin@example.com", "GET", `/api/u/owner/games/${id}`)).statusCode, 404);
    assert.equal((await as("robin@example.com", "GET", `/api/u/owner/games/${id}/achievements`)).statusCode, 404);
  }
  const reasons = Object.fromEntries(hiddenFromFriends(db, OWNER, OWNER).map((g) => [g.appid, g.reason]));
  assert.deepEqual(reasons, { 2: "steam", 3: "collection", 4: "manual", 5: "unchecked" });
  // Showing one by hand beats what Steam says, at once.
  assert.deepEqual((await as(ADMIN, "PUT", "/api/privacy/2", { hidden: false })).json(), { friendsHidden: null });
  assert.equal((await as("robin@example.com", "GET", "/api/u/owner/games/2")).statusCode, 200);
  assert.ok(!("friendsHidden" in (await as("robin@example.com", "GET", "/api/u/owner/games/2")).json()));
  await app.close();
});

test("the friends' view can't be written to", () => {
  const db = world();
  const view = openFriendsView(db.location()!, OWNER);
  assert.throws(() => view.exec("DELETE FROM main.tiers"), /readonly/);
  view.close();
});

test("private-game check: refusals are private once another game answers, errors stay hidden, choices are kept", async () => {
  const db = tempDb();
  storeOwnedGames(db, OWNER, games(1, 2, 3, 4));
  setGameHidden(db, OWNER, 4, true);
  mockFetch((url) => {
    const id = Number(url.searchParams.get("appid"));
    if (id === 1) return json({ playerstats: { success: false, error: "Profile is not public" } }, 403);
    if (id === 2) return json({ playerstats: { success: false, error: "Requested app has no stats" } }, 400);
    return json({ playerstats: { success: false, error: "Internal server error" } }, 500);
  });
  assert.deepEqual(await checkPrivateGames(db, KEY, OWNER, { delayMs: 0, now: NOW }), { due: 3, public: 1, private: 1, unknown: 1 });
  const reasons = () => Object.fromEntries(hiddenFromFriends(db, OWNER, OWNER).map((g) => [g.appid, g.reason]));
  assert.deepEqual(reasons(), { 1: "steam", 3: "unknown", 4: "manual" });
  // A Steam outage doesn't hide what was known to be public, or show what was private.
  mock.restoreAll();
  mockFetch(() => new Response("", { status: 500 }));
  await checkPrivateGames(db, KEY, OWNER, { delayMs: 0, now: NOW + 30 * 86400 });
  assert.deepEqual(reasons(), { 1: "steam", 3: "unknown", 4: "manual" });
});

test("private-game check: a profile that refuses everything is an error, and marks nothing", async () => {
  const db = tempDb();
  storeOwnedGames(db, OWNER, games(...Array.from({ length: 30 }, (_, i) => i + 1)));
  mockFetch(() => json({}, 403));
  await assert.rejects(checkPrivateGames(db, KEY, OWNER, { delayMs: 0 }), /Game details to Public/);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM game_privacy").get() as { n: number }).n, 0);
});

// --- Setting people up ---

test("Steam lookup takes an ID, a profile address or a custom name", async () => {
  const asked: string[] = [];
  mockFetch((url) => {
    if (url.pathname.includes("ResolveVanityURL")) {
      const v = url.searchParams.get("vanityurl")!;
      asked.push(v);
      return json({ response: v === "robin" ? { success: 1, steamid: FRIEND } : { success: 42 } });
    }
    return json({ response: { players: [{ steamid: url.searchParams.get("steamids"), personaname: "Robin", communityvisibilitystate: 3 }] } });
  });
  for (const input of [FRIEND, ` https://steamcommunity.com/profiles/${FRIEND}/ `, "https://steamcommunity.com/id/robin/", "steamcommunity.com/id/robin?x=1", "robin"]) {
    assert.deepEqual(await findSteamProfile(KEY, input), { steamId: FRIEND, name: "Robin", isPublic: true }, input);
  }
  assert.deepEqual(asked, ["robin", "robin", "robin"]);
  assert.equal(await findSteamProfile(KEY, "nobody"), null);
  assert.equal(await findSteamProfile(KEY, "https://example.com/id/robin"), null);
});

test("uploading collections works on your own page only", async () => {
  const db = world();
  const { app, as } = await accessApp(db);
  const file = [["user-collections.favorite", { key: "user-collections.favorite", value: JSON.stringify({ id: "favorite", name: "Favorites", added: [1] }) }]];
  assert.deepEqual((await as("robin@example.com", "POST", "/api/u/robin/collections", file)).json(), { imported: 1 });
  assert.equal((await as("robin@example.com", "POST", "/api/u/sam/collections", file)).statusCode, 403);
  assert.equal((await as("robin@example.com", "POST", "/api/u/robin/collections", { no: 1 })).statusCode, 400);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM collections WHERE steamid = ?").get(OWNER) as { n: number }).n, 2);
  await app.close();
});

test("one friend's private profile is noted on their page, and doesn't fail the sync or alert", async () => {
  const db = tempDb();
  addUser(db, config, { steamId: FRIEND, username: "robin", email: "robin@example.com" });
  addUser(db, config, { steamId: OTHER, username: "sam", email: "sam@example.com" });
  mockFetch((url) => {
    if (url.pathname.includes("GetOwnedGames")) {
      const id = url.searchParams.get("steamid");
      return json({ response: id === FRIEND ? {} : { game_count: 1, games: games(id === OWNER ? 1 : 2) } });
    }
    return new Response("", { status: 404 });
  });
  const alerts: string[] = [];
  const jobs = new JobRunner(db, async (m) => void alerts.push(m));
  const quiet = loadConfig({ ...env, ADMIN_EMAIL: ADMIN, IMAGE_PREFILL: "0" });
  const s = new Scheduler(db, quiet, jobs, { delayMs: 0, backoffMs: 1 });
  s.trigger();
  while (!jobs.lastOk("owned")) await new Promise((r) => setTimeout(r, 5));
  await s.stop();
  assert.match(userByName(db, "robin")!.syncError!, /Game details/);
  assert.equal(userByName(db, "sam")!.syncError, null);
  assert.ok(userByName(db, "sam")!.syncedAt);
  assert.ok(!alerts.some((a) => /owned/.test(a)));
  recordSync(db, FRIEND, null);
  const { app, as } = await accessApp(db);
  recordSync(db, FRIEND, "Steam said no");
  const jobsSeen = (await as("robin@example.com", "GET", "/api/u/robin/sync/status")).json().jobs as { name: string; lastError: string | null }[];
  assert.equal(jobsSeen.find((j) => j.name === "owned")!.lastError, "Steam said no");
  await app.close();
});

test("adding someone interrupts a long crawl, then syncs; a refused change restarts it too", async () => {
  const db = tempDb();
  storeOwnedGames(db, OWNER, games(1));
  let owned = 0;
  mockFetch((url) => {
    if (url.pathname.includes("GetOwnedGames")) {
      owned++;
      return json({ response: { game_count: 1, games: games(1) } });
    }
    return new Response("", { status: 429 });
  });
  const s = new Scheduler(db, loadConfig({ STEAM_ID: OWNER, STEAM_API_KEY: KEY, DATA_DIR: ".", IMAGE_PREFILL: "0" }), new JobRunner(db, async () => {}), { backoffMs: 60_000 });
  s.trigger();
  while (!owned) await new Promise((r) => setTimeout(r, 5));
  const cfg = loadConfig({ STEAM_ID: OWNER, DATA_DIR: "." });
  await s.interrupt(() => addUser(db, cfg, { steamId: FRIEND, username: "robin" }));
  assert.ok(s.running);
  await assert.rejects(s.interrupt(() => addUser(db, cfg, { steamId: FRIEND, username: "robin" })), /already has a page/);
  assert.ok(s.running);
  while (owned < 4) await new Promise((r) => setTimeout(r, 5));
  await s.stop();
  assert.equal(s.running, false);
});
