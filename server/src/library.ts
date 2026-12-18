import type { Db } from "./db.js";
import { evaluateDynamic, type AppFacts } from "./steam/dynamic.js";

/** What the dynamic-collection filters need to know about each owned game. */
export function loadAppFacts(db: Db, steamId: string): AppFacts[] {
  const rows = db
    .prepare(
      `SELECT o.appid, a.name, o.playtime_minutes, a.tag_ids_json, a.category_ids_json
       FROM owned_games o JOIN apps a ON a.appid = o.appid WHERE o.steamid = ?`,
    )
    .all(steamId) as {
    appid: number;
    name: string;
    playtime_minutes: number;
    tag_ids_json: string | null;
    category_ids_json: string | null;
  }[];
  return rows.map((r) => ({
    appid: r.appid,
    name: r.name,
    playtimeMinutes: r.playtime_minutes,
    tagIds: r.tag_ids_json ? (JSON.parse(r.tag_ids_json) as number[]) : [],
    categoryIds: r.category_ids_json ? (JSON.parse(r.category_ids_json) as number[]) : [],
  }));
}

interface CollectionRow {
  id: string;
  name: string;
  kind: string;
  added_json: string;
  removed_json: string;
  filter_json: string | null;
  imported_at: number;
}

function collectionRows(db: Db, steamId: string): CollectionRow[] {
  return db
    .prepare(
      `SELECT id, name, kind, added_json, removed_json, filter_json, imported_at
       FROM collections WHERE steamid = ? ORDER BY name COLLATE NOCASE`,
    )
    .all(steamId) as unknown as CollectionRow[];
}

function manualMembers(r: CollectionRow): Set<number> {
  const removed = new Set(JSON.parse(r.removed_json) as number[]);
  return new Set((JSON.parse(r.added_json) as number[]).filter((id) => !removed.has(id)));
}

export interface CollectionSummary {
  id: string;
  name: string;
  kind: string;
  /**
   * Manual: games listed. Dynamic: owned games matching, Hidden ones left out as the Steam
   * client does. Null when a dynamic collection can't be evaluated yet (see `note`).
   */
  count: number | null;
  /** Why a dynamic count is missing or may be incomplete. */
  note?: string;
  importedAt: number;
}

export function listCollections(db: Db, steamId: string): CollectionSummary[] {
  const rows = collectionRows(db, steamId);
  let facts: AppFacts[] | null = null;
  let hidden: Set<number> | null = null;
  let storeIncomplete = false;

  return rows.map((r) => {
    const base = { id: r.id, name: r.name, kind: r.kind, importedAt: r.imported_at };
    if (r.kind !== "dynamic") return { ...base, count: manualMembers(r).size };

    if (!facts) {
      facts = loadAppFacts(db, steamId);
      const hiddenRow = rows.find((x) => x.id === "hidden");
      hidden = hiddenRow ? manualMembers(hiddenRow) : new Set();
      const pending = db
        .prepare(
          `SELECT COUNT(*) AS n FROM owned_games o JOIN apps a ON a.appid = o.appid
           WHERE o.steamid = ? AND a.items_fetched_at IS NULL`,
        )
        .get(steamId) as { n: number };
      storeIncomplete = pending.n > 0;
    }
    if (!facts.length) return { ...base, count: null, note: "waiting for the library sync" };

    const result = evaluateDynamic(
      r.filter_json ? JSON.parse(r.filter_json) : null,
      JSON.parse(r.added_json) as number[],
      JSON.parse(r.removed_json) as number[],
      facts,
    );
    if (!result.members) return { ...base, count: null, note: `can't evaluate: ${result.reason}` };
    let count = 0;
    for (const id of result.members) if (!hidden!.has(id)) count++;
    return storeIncomplete ? { ...base, count, note: "store data still loading" } : { ...base, count };
  });
}

export interface LibraryProgress {
  owned: number;
  storeItems: { done: number; total: number };
  storeDetails: { done: number; total: number };
  tags: number;
}

export function libraryProgress(db: Db, steamId: string): LibraryProgress {
  const one = (sql: string) => (db.prepare(sql).get(steamId) as { n: number }).n;
  const owned = one("SELECT COUNT(*) AS n FROM owned_games WHERE steamid = ?");
  const itemsDone = one(
    `SELECT COUNT(*) AS n FROM owned_games o JOIN apps a ON a.appid = o.appid
     WHERE o.steamid = ? AND a.items_fetched_at IS NOT NULL`,
  );
  const detailsTotal = one(
    `SELECT COUNT(*) AS n FROM owned_games o JOIN apps a ON a.appid = o.appid
     WHERE o.steamid = ? AND a.items_fetched_at IS NOT NULL AND (a.type IN ('game', 'mod') OR a.type IS NULL)`,
  );
  const detailsDone = one(
    `SELECT COUNT(*) AS n FROM owned_games o JOIN apps a ON a.appid = o.appid
     WHERE o.steamid = ? AND a.items_fetched_at IS NOT NULL AND (a.type IN ('game', 'mod') OR a.type IS NULL)
       AND a.store_fetched_at IS NOT NULL`,
  );
  const tags = (db.prepare("SELECT COUNT(*) AS n FROM tags").get() as { n: number }).n;
  return {
    owned,
    storeItems: { done: itemsDone, total: owned },
    storeDetails: { done: detailsDone, total: detailsTotal },
    tags,
  };
}
