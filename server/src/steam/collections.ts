/**
 * Parses Steam's local collections store.
 *
 * The Steam client keeps library collections in
 *   Steam/userdata/<accountid>/config/cloudstorage/cloud-storage-namespace-1.json
 * as a JSON array of [key, entry] pairs. Collections are the keys "user-collections.<id>";
 * entry.value is itself a JSON string: { id, name, added: appid[], removed: appid[], filterSpec? }.
 * Manual collections list their games in `added`. Dynamic collections carry a `filterSpec`
 * (tag IDs, store categories, play state) and use added/removed as manual overrides.
 */

export interface SteamCollection {
  /** e.g. "favorite", "hidden", "uc-AbC123" */
  id: string;
  name: string;
  kind: "manual" | "dynamic";
  added: number[];
  removed: number[];
  filterSpec: unknown | null;
  /** Favorites and Hidden are built into Steam. */
  builtin: boolean;
}

const PREFIX = "user-collections.";

function appIds(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  return value.filter((n): n is number => Number.isInteger(n) && n > 0);
}

export function parseCollections(raw: string | unknown): SteamCollection[] {
  const data: unknown = typeof raw === "string" ? JSON.parse(raw) : raw;
  if (!Array.isArray(data)) {
    throw new Error("Not a Steam cloud-storage namespace file (expected a JSON array)");
  }
  const out: SteamCollection[] = [];
  for (const entry of data) {
    if (!Array.isArray(entry) || entry.length < 2) continue;
    const [key, meta] = entry as [unknown, Record<string, unknown> | null];
    if (typeof key !== "string" || !key.startsWith(PREFIX)) continue;
    if (!meta || meta.is_deleted || typeof meta.value !== "string") continue;
    let value: Record<string, unknown>;
    try {
      value = JSON.parse(meta.value);
    } catch {
      continue;
    }
    const id = key.slice(PREFIX.length);
    const filterSpec = value.filterSpec ?? null;
    out.push({
      id,
      name: typeof value.name === "string" && value.name ? value.name : id,
      kind: filterSpec ? "dynamic" : "manual",
      added: appIds(value.added),
      removed: appIds(value.removed),
      filterSpec,
      builtin: id === "favorite" || id === "hidden",
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Collections a backlog randomizer should skip by default: Hidden, plus any whose name
 * says the game is finished or ruled out ("Completed", "Done With", "Never Play", ...).
 * "beat" and "played" are left out on purpose: they match backlog names such as
 * "Beat 'em ups" and "To Be Played".
 */
const FINISHED_PATTERN = /\b(complete[ds]?|completion|finished|beaten|done|never|abandon(ed)?|dropped)\b/i;

export function defaultExcludedCollectionIds(collections: SteamCollection[]): string[] {
  return collections
    .filter((c) => c.id === "hidden" || (c.kind === "manual" && FINISHED_PATTERN.test(c.name)))
    .map((c) => c.id);
}
