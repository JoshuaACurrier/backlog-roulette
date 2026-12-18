import { test } from "node:test";
import assert from "node:assert/strict";
import { defaultExcludedCollectionIds, parseCollections } from "../src/steam/collections.js";
import { accountIdToSteamId64, steamId64ToAccountId } from "../src/steam/ids.js";

const entry = (id: string, value: object, extra: object = {}) => [
  `user-collections.${id}`,
  { key: `user-collections.${id}`, timestamp: 1, value: JSON.stringify(value), version: "1", ...extra },
];

const fixture = [
  ["some-other-key", { key: "some-other-key", value: "{}" }],
  entry("hidden", { id: "hidden", name: "Hidden", added: [10, 20], removed: [] }),
  entry("favorite", { id: "favorite", name: "Favorites", added: [30], removed: [] }),
  entry("uc-a", { id: "uc-a", name: "Completed Games", added: [40, 50], removed: [] }),
  entry("uc-b", { id: "uc-b", name: "never gonna play", added: [60], removed: [] }),
  entry("uc-c", { id: "uc-c", name: "next games", added: [70, "bad", -1], removed: [] }),
  entry("uc-d", {
    id: "uc-d",
    name: "Platformers",
    added: [],
    removed: [],
    filterSpec: { nFormatVersion: 2, filterGroups: [{ rgOptions: [1625] }] },
  }),
  entry("uc-e", { id: "uc-e", name: "Unplayed", added: [], removed: [], filterSpec: { filterGroups: [] } }),
  entry("uc-gone", { id: "uc-gone", name: "Deleted one", added: [1] }, { is_deleted: true }),
  ["user-collections.uc-broken", { key: "user-collections.uc-broken", value: "{not json" }],
];

test("parses manual and dynamic collections and skips deleted or broken ones", () => {
  const cols = parseCollections(JSON.stringify(fixture));
  assert.deepEqual(
    cols.map((c) => c.name),
    ["Completed Games", "Favorites", "Hidden", "never gonna play", "next games", "Platformers", "Unplayed"],
  );
  const platformers = cols.find((c) => c.id === "uc-d")!;
  assert.equal(platformers.kind, "dynamic");
  assert.ok(platformers.filterSpec);
  assert.deepEqual(cols.find((c) => c.id === "uc-c")!.added, [70]);
  assert.equal(cols.find((c) => c.id === "hidden")!.builtin, true);
});

test("default exclusions: Hidden plus finished or ruled-out manual collections", () => {
  const ids = defaultExcludedCollectionIds(parseCollections(fixture));
  assert.deepEqual(ids.sort(), ["hidden", "uc-a", "uc-b"]);
});

test("exclusion names: finished or ruled-out names match, backlog-sounding names don't", () => {
  const manual = (name: string) => ({
    id: name,
    name,
    kind: "manual" as const,
    added: [],
    removed: [],
    filterSpec: null,
    builtin: false,
  });
  const excluded = ["Completed Games", "Done With", "Never Play", "never gonna play", "Abandoned", "Dropped", "Beaten"];
  const kept = ["Beat 'em ups", "To Be Played", "Unplayed", "Played a bit", "next games", "Doneness", "Party games"];
  const ids = defaultExcludedCollectionIds([...excluded, ...kept].map(manual));
  assert.deepEqual(ids.sort(), [...excluded].sort());
});

test("rejects files that aren't a namespace array", () => {
  assert.throws(() => parseCollections("{}"), /expected a JSON array/);
});

test("account ID and SteamID64 convert both ways", () => {
  assert.equal(accountIdToSteamId64(12345), "76561197960278073");
  assert.equal(steamId64ToAccountId("76561197960278073"), 12345);
});
