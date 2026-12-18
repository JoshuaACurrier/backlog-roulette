import { test } from "node:test";
import assert from "node:assert/strict";
import { buildApp } from "../src/app.js";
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

test("cloudflare-access mode refuses requests without an Access token, except health", async () => {
  const app = await makeApp({
    AUTH_MODE: "cloudflare-access",
    CF_ACCESS_TEAM_DOMAIN: "example.cloudflareaccess.com",
    CF_ACCESS_AUD: "aud",
  });
  assert.equal((await app.inject({ method: "GET", url: "/api/collections" })).statusCode, 401);
  assert.equal((await app.inject({ method: "GET", url: "/api/health" })).statusCode, 200);
});
