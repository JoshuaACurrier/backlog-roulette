import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb, type Db } from "../src/db.js";
import { storeOwnedGames } from "../src/sync/owned.js";
import { history, spin } from "../src/randomizer.js";
import { setTier } from "../src/tiers.js";
import { MIN_RANKED, tasteModel, tasteWeights, weightedIndex } from "../src/taste.js";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";

const STEAM_ID = "76561197960278073";
const NOW = 1_800_000_000;
const ROGUE = 1716;
const FARM = 87918;

/**
 * Games 1-20 are played and ranked: 1-10 are Roguelikes in S, 11-20 Farming Sims in F.
 * Games 21-40 are the unplayed backlog: 21-30 Roguelikes, 31-40 Farming Sims.
 */
function fixture(ranked = 20): Db {
  const db = openDb(":memory:");
  storeOwnedGames(
    db,
    STEAM_ID,
    Array.from({ length: 40 }, (_, i) => ({ appid: i + 1, name: `Game ${i + 1}`, playtime_forever: i < 20 ? 600 : 0 })),
    NOW,
  );
  const set = db.prepare("UPDATE apps SET type = 'game', tag_ids_json = ?, items_fetched_at = 1 WHERE appid = ?");
  for (let id = 1; id <= 40; id++) set.run(JSON.stringify([(id - 1) % 20 < 10 ? ROGUE : FARM]), id);
  db.prepare(`INSERT INTO tags (tagid, name) VALUES (${ROGUE}, 'Roguelike'), (${FARM}, 'Farming Sim')`).run();
  for (let id = 1; id <= ranked; id++) setTier(db, STEAM_ID, id, id <= 10 ? "s" : "f", NOW);
  return db;
}

test("taste: tags on high tiers score up, low tiers down; weights average 1 and stay within limits", () => {
  const db = fixture();
  const model = tasteModel(db, STEAM_ID);
  assert.equal(model.ranked, 20);
  assert.ok(model.affinity.get(ROGUE)! > 0 && model.affinity.get(FARM)! < 0);
  const w = tasteWeights([{ tags: [ROGUE] }, { tags: [FARM] }, { tags: [] }], model);
  assert.ok(w[0] > w[2] && w[2] > w[1]);
  assert.ok(Math.abs(w.reduce((s, x) => s + x, 0) / w.length - 1) < 1e-9);
  assert.ok(w.every((x) => x > 0.1 && x < 6));
  assert.deepEqual(tasteWeights([{ tags: [1] }, { tags: [2] }], { ranked: 0, affinity: new Map() }), [1, 1], "no taste, no lean");
});

test("taste: weighted draws follow the weights", () => {
  let i = 0;
  const seq = (n: number) => i++ % n;
  const counts = [0, 0, 0];
  for (let k = 0; k < 6000; k++) counts[weightedIndex([3, 1, 2], seq)]++;
  assert.deepEqual(counts, [3000, 1000, 2000]);
});

test("taste spins lean toward liked games, explain why, and stay reproducible with a seed", () => {
  const db = fixture();
  let rogue = 0;
  for (let k = 0; k < 600; k++) {
    const r = spin(db, STEAM_ID, { taste: true }, NOW)!;
    if (r.game.appid <= 30) rogue++;
  }
  assert.ok(rogue > 420, `Roguelikes picked ${rogue} of 600`);
  const r = spin(db, STEAM_ID, { taste: true, seed: "moss" }, NOW)!;
  assert.equal(spin(db, STEAM_ID, { taste: true, seed: "moss" }, NOW)!.game.appid, r.game.appid);
  const liked = Array.from({ length: 50 }, () => spin(db, STEAM_ID, { taste: true }, NOW)!).find((x) => x.game.appid <= 30)!;
  assert.deepEqual(liked.taste!.liked, ["Roguelike"]);
  assert.ok(liked.taste!.boost > 1);
  assert.deepEqual(history(db, STEAM_ID)[0].filters, { taste: true });
  assert.equal(spin(db, STEAM_ID, {}, NOW)!.taste, undefined);
});

test("routes: a taste spin needs enough ranked games; the pool reports how many there are", async () => {
  const db = fixture(MIN_RANKED - 1);
  const app = await buildApp(loadConfig({ STEAM_ID, DATA_DIR: "." }), db, { webRoot: "does-not-exist" });
  assert.deepEqual((await app.inject({ url: "/api/pool" })).json().taste, { ranked: MIN_RANKED - 1, minimum: MIN_RANKED });
  const r = await app.inject({ method: "POST", url: "/api/spin", payload: { taste: true } });
  assert.equal(r.statusCode, 409);
  assert.match(r.json().error, /Rank at least 10 games/);
  setTier(db, STEAM_ID, 20, "f", NOW);
  const ok = await app.inject({ method: "POST", url: "/api/spin", payload: { taste: true } });
  assert.equal(ok.statusCode, 200);
  assert.ok(ok.json().taste);
  await app.close();
});
