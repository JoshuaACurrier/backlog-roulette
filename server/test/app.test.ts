import { test } from "node:test";
import assert from "node:assert/strict";
import { Writable } from "node:stream";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { buildApp, type AppOptions } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { openDb } from "../src/db.js";

const STEAM_ID = "76561197960278073";
const namespaceFile = JSON.stringify([
  [
    "user-collections.favorite",
    { key: "user-collections.favorite", value: JSON.stringify({ id: "favorite", name: "Favorites", added: [1, 2] }) },
  ],
]);

async function makeApp(env: Record<string, string> = {}) {
  const config = loadConfig({ STEAM_ID, SYNC_TOKEN: "s3cret", DATA_DIR: ".", ...env });
  return buildApp(config, openDb(":memory:"), { webRoot: "does-not-exist" });
}

test("health reports configuration without secrets", async () => {
  const app = await makeApp({ STEAM_API_KEY: "key" });
  const res = await app.inject({ method: "GET", url: "/api/health" });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(body.steamConfigured, true);
  assert.equal(body.importEnabled, true);
  assert.ok(!JSON.stringify(body).includes("s3cret"));
});

test("collections import needs the sync token, then lists the result", async () => {
  const app = await makeApp();
  const post = (auth?: string) =>
    app.inject({
      method: "POST",
      url: "/api/collections/import",
      headers: { "content-type": "application/json", ...(auth ? { authorization: auth } : {}) },
      payload: namespaceFile,
    });

  assert.equal((await post()).statusCode, 401);
  assert.equal((await post("Bearer wrong")).statusCode, 401);
  const ok = await post("Bearer s3cret");
  assert.equal(ok.statusCode, 200);
  assert.deepEqual(ok.json(), { imported: 1 });

  const list = await app.inject({ method: "GET", url: "/api/collections" });
  assert.equal(list.json().collections[0].name, "Favorites");
  assert.equal(list.json().collections[0].count, 2);
});

test("import is refused for another account and when no token is configured", async () => {
  const app = await makeApp();
  const other = await app.inject({
    method: "POST",
    url: "/api/collections/import?steamid=76561197960265729",
    headers: { "content-type": "application/json", authorization: "Bearer s3cret" },
    payload: namespaceFile,
  });
  assert.equal(other.statusCode, 400);

  const noToken = await makeApp({ SYNC_TOKEN: "" });
  const res = await noToken.inject({
    method: "POST",
    url: "/api/collections/import",
    headers: { "content-type": "application/json", authorization: "Bearer " },
    payload: namespaceFile,
  });
  assert.equal(res.statusCode, 503);
});

test("sync status reports progress, and POST /api/sync starts at most one run", async () => {
  const config = loadConfig({ STEAM_ID, STEAM_API_KEY: "k", DATA_DIR: "." });
  let running = false;
  const sync = {
    get running() {
      return running;
    },
    trigger() {
      if (running) return false;
      running = true;
      return true;
    },
  };
  const app = await buildApp(config, openDb(":memory:"), { webRoot: "does-not-exist", sync });
  const status = (await app.inject({ method: "GET", url: "/api/sync/status" })).json();
  assert.equal(status.running, false);
  assert.deepEqual(status.library.storeItems, { done: 0, total: 0 });
  assert.equal((await app.inject({ method: "POST", url: "/api/sync" })).statusCode, 202);
  assert.equal((await app.inject({ method: "POST", url: "/api/sync" })).statusCode, 409);

  const noSync = await makeApp();
  assert.equal((await noSync.inject({ method: "POST", url: "/api/sync" })).statusCode, 503);
});

const TEAM = "example.cloudflareaccess.com";
const AUD = "test-aud";

/** An Access app with a local signing key standing in for the team's published keys. */
async function makeAccessApp(extra: AppOptions = {}) {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const { privateKey: otherKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256" };
  const config = loadConfig({
    STEAM_ID,
    SYNC_TOKEN: "s3cret",
    DATA_DIR: ".",
    AUTH_MODE: "cloudflare-access",
    CF_ACCESS_TEAM_DOMAIN: TEAM,
    CF_ACCESS_AUD: AUD,
  });
  const app = await buildApp(config, openDb(":memory:"), {
    webRoot: "does-not-exist",
    accessKeys: createLocalJWKSet({ keys: [jwk] }),
    ...extra,
  });
  const sign = (opts: { key?: CryptoKey; aud?: string; iss?: string; exp?: string | number } = {}) =>
    new SignJWT({ email: "someone@example.com" })
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setIssuer(opts.iss ?? `https://${TEAM}`)
      .setAudience(opts.aud ?? AUD)
      .setIssuedAt()
      .setExpirationTime(opts.exp ?? "5m")
      .sign(opts.key ?? privateKey);
  const get = (url: string, token?: string) =>
    app.inject({ method: "GET", url, headers: token ? { "cf-access-jwt-assertion": token } : {} });
  return { app, sign, get, otherKey };
}

test("cloudflare-access: a valid Access token is accepted", async () => {
  const { sign, get } = await makeAccessApp();
  assert.equal((await get("/api/collections", await sign())).statusCode, 200);
});

test("cloudflare-access: no token is 401 on every route but the two exemptions", async () => {
  const { get } = await makeAccessApp();
  for (const url of ["/api/collections", "/", "/index.html", "/api/nope", "/API/HEALTH", "/api/health/../collections"]) {
    assert.equal((await get(url)).statusCode, 401, url);
  }
  assert.equal((await get("/api/health")).statusCode, 200);
});

test("cloudflare-access: forged, wrong-audience, wrong-issuer, expired and unsigned tokens are refused", async () => {
  const { sign, get, otherKey } = await makeAccessApp();
  const past = Math.floor(Date.now() / 1000) - 3600;
  const bad = {
    forged: await sign({ key: otherKey }),
    wrongAud: await sign({ aud: "someone-elses-app" }),
    wrongIss: await sign({ iss: "https://evil.cloudflareaccess.com" }),
    expired: await sign({ exp: past }),
    unsigned: `${Buffer.from('{"alg":"none"}').toString("base64url")}.${Buffer.from(
      JSON.stringify({ aud: AUD, iss: `https://${TEAM}`, exp: past + 7200 }),
    ).toString("base64url")}.`,
    garbage: "not-a-jwt",
  };
  for (const [name, token] of Object.entries(bad)) {
    assert.equal((await get("/api/collections", token)).statusCode, 403, name);
  }
});

test("cloudflare-access: the collections import needs only the sync token", async () => {
  const { app } = await makeAccessApp();
  const post = (auth: string) =>
    app.inject({
      method: "POST",
      url: "/api/collections/import",
      headers: { "content-type": "application/json", authorization: auth },
      payload: namespaceFile,
    });
  assert.equal((await post("Bearer wrong")).statusCode, 401);
  assert.equal((await post("Bearer s3cret")).statusCode, 200);
});

test("request logs never contain the sync token or the Access token", async () => {
  let logged = "";
  const logStream = new Writable({
    write(chunk, _enc, done) {
      logged += chunk.toString();
      done();
    },
  });
  const { app, sign } = await makeAccessApp({ logger: true, logStream });
  const accessToken = await sign();
  await app.inject({
    method: "POST",
    url: "/api/collections/import",
    headers: { "content-type": "application/json", authorization: "Bearer s3cret", "cf-access-jwt-assertion": accessToken },
    payload: namespaceFile,
  });
  await app.inject({ method: "GET", url: "/api/collections", headers: { "cf-access-jwt-assertion": accessToken } });
  assert.ok(logged.includes("/api/collections/import"), "expected request log lines");
  assert.ok(!logged.includes("s3cret"));
  assert.ok(!logged.includes(accessToken));
});
