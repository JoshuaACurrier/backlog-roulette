/**
 * M0 data spike: run on the PC where Steam is installed.
 *
 *   npm run spike                         # collections only (no key needed) + a tag lookup test
 *   npm run spike -- --tags               # with STEAM_API_KEY: also count tags across the whole pool
 *   npm run spike -- --file <path>        # use a specific cloud-storage-namespace-1.json
 *   npm run spike -- --steam-root <path>  # Steam isn't in the default folder
 *
 * Reads STEAM_API_KEY (and optionally STEAM_ID) from .env. Prints counts only; it never
 * prints the key.
 */
import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { defaultExcludedCollectionIds, parseCollections, type SteamCollection } from "../server/src/steam/collections.js";
import { getOwnedGames, getStoreItems } from "../server/src/steam/api.js";
import { accountIdToSteamId64 } from "../server/src/steam/ids.js";

const args = process.argv.slice(2);
const argValue = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

function findCollectionsFile(): { file: string; accountId?: string } {
  const explicit = argValue("--file");
  if (explicit) return { file: explicit };
  const steamRoot =
    argValue("--steam-root") ??
    (process.platform === "win32"
      ? path.join(process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", "Steam")
      : path.join(process.env.HOME ?? "", ".steam", "steam"));
  const userdata = path.join(steamRoot, "userdata");
  if (!fs.existsSync(userdata)) throw new Error(`No Steam userdata folder at ${userdata}; pass --steam-root or --file`);
  // Several accounts may have logged in on this PC; take the one with the most collections.
  const candidates = fs
    .readdirSync(userdata)
    .map((accountId) => ({
      accountId,
      file: path.join(userdata, accountId, "config", "cloudstorage", "cloud-storage-namespace-1.json"),
    }))
    .filter((c) => fs.existsSync(c.file))
    .map((c) => ({ ...c, count: parseCollections(fs.readFileSync(c.file, "utf8")).length }))
    .sort((a, b) => b.count - a.count);
  if (!candidates.length) throw new Error(`No collections file under ${userdata}`);
  return candidates[0];
}

function members(c: SteamCollection): Set<number> {
  return new Set(c.added.filter((id) => !c.removed.includes(id)));
}

const { file, accountId } = findCollectionsFile();
const collections = parseCollections(fs.readFileSync(file, "utf8"));
console.log(`\nCollections (${collections.length}) from ${file}`);
for (const c of collections) {
  const size = c.kind === "dynamic" ? "dynamic" : String(c.added.length);
  console.log(`  ${c.name.padEnd(28)} ${size}`);
}

const excluded = defaultExcludedCollectionIds(collections);
const excludedCols = collections.filter((c) => excluded.includes(c.id));
console.log(`\nExcluded by default: ${excludedCols.map((c) => c.name).join(", ") || "(none)"}`);

const apiKey = process.env.STEAM_API_KEY?.trim();
const steamId = process.env.STEAM_ID?.trim() || (accountId ? accountIdToSteamId64(accountId) : "");

let pool: number[] = [];
if (!apiKey) {
  console.log("\nNo STEAM_API_KEY in .env: skipping the owned-games part.");
} else if (!steamId) {
  console.log("\nNo STEAM_ID in .env and none could be derived from the folder: skipping owned games.");
} else {
  const owned = await getOwnedGames(apiKey, steamId);
  const unplayed = owned.filter((g) => g.playtime_forever === 0);
  const inAny = (ids: string[]) => {
    const set = new Set<number>();
    for (const c of collections.filter((c) => ids.includes(c.id))) for (const id of members(c)) set.add(id);
    return set;
  };
  const withoutHidden = inAny(excluded);
  const notHidden = inAny(excluded.filter((id) => id !== "hidden"));
  pool = unplayed.filter((g) => !withoutHidden.has(g.appid)).map((g) => g.appid);
  const poolWithHidden = unplayed.filter((g) => !notHidden.has(g.appid));
  const under = (mins: number) => owned.filter((g) => g.playtime_forever > 0 && g.playtime_forever < mins).length;

  console.log(`\nOwned games:            ${owned.length}`);
  console.log(`Never launched:         ${unplayed.length}`);
  console.log(`Played under 10 min:    ${under(10)}   (under 30 min: ${under(30)})`);
  console.log(`Backlog pool:           ${pool.length}   (Hidden excluded, the default)`);
  console.log(`Backlog pool + Hidden:  ${poolWithHidden.length}`);
}

// Tag lookup: the store's batched browse service, no key needed.
const sample = (pool.length ? pool : collections.flatMap((c) => c.added)).slice(0, 5);
if (sample.length) {
  const items = await getStoreItems(sample);
  console.log(`\nTag lookup test (IStoreBrowseService/GetItems, ${sample.length} apps):`);
  for (const item of items) {
    const tags = item.tagids ?? item.tags?.map((t) => t.tagid) ?? [];
    console.log(`  ${String(item.appid ?? item.id).padEnd(8)} ${(item.name ?? "?").slice(0, 34).padEnd(34)} tags: ${tags.slice(0, 8).join(", ") || "(none)"}`);
  }
}

if (args.includes("--tags") && pool.length) {
  const counts = new Map<number, number>();
  for (let i = 0; i < pool.length; i += 50) {
    for (const item of await getStoreItems(pool.slice(i, i + 50))) {
      for (const tagid of item.tagids ?? item.tags?.map((t) => t.tagid) ?? []) counts.set(tagid, (counts.get(tagid) ?? 0) + 1);
    }
  }
  const top = [...counts].sort((a, b) => b[1] - a[1]).slice(0, 25);
  console.log(`\nTop tags in the pool (tag id: games): ${top.map(([id, n]) => `${id}: ${n}`).join(", ")}`);
}
console.log("");
