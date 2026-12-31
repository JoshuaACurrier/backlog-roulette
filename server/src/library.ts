import type { Db } from "./db.js";
import { evaluateDynamic, type AppFacts } from "./steam/dynamic.js";
import type { StoreItem } from "./steam/api.js";
import type { trimDetails } from "./sync/store.js";
import { filterTime, gameTime, mergeCoop, parseCoop, type Coop, type GameTime } from "./igdb.js";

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
  /** Games looked up on IGDB. */
  igdb: { done: number; total: number };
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
  const igdbDone = one(
    `SELECT COUNT(*) AS n FROM owned_games o JOIN apps a ON a.appid = o.appid JOIN igdb i ON i.appid = o.appid
     WHERE o.steamid = ? AND a.items_fetched_at IS NOT NULL AND (a.type IN ('game', 'mod') OR a.type IS NULL)`,
  );
  const tags = (db.prepare("SELECT COUNT(*) AS n FROM tags").get() as { n: number }).n;
  return {
    owned,
    storeItems: { done: itemsDone, total: owned },
    storeDetails: { done: detailsDone, total: detailsTotal },
    igdb: { done: igdbDone, total: detailsTotal },
    tags,
  };
}

// --- Library listing and game pages (M2) ---

/** Steam user reviews. */
export interface Reviews {
  /** Percent positive. */
  percent: number;
  count: number;
  /** Steam's words for it, such as "Very Positive". */
  label: string | null;
}

export function reviewsOf(item: StoreItem | null): Reviews | null {
  const r = item?.reviews?.summary_filtered;
  if (!r?.review_count || typeof r.percent_positive !== "number") return null;
  return { percent: r.percent_positive, count: r.review_count, label: r.review_score_label ?? null };
}

export interface LibraryGame {
  appid: number;
  name: string;
  /** game, mod, dlc, software, demo, playtest, music, type-<n>; null when delisted. */
  type: string | null;
  playtime: number;
  lastPlayed: number | null;
  /** Unix seconds. */
  release: number | null;
  /** Time to beat in seconds (normal, else rushed), and how many people it's based on. */
  time: { seconds: number; submissions: number } | null;
  reviews: Reviews | null;
  coop: Coop | null;
  /** Steam Deck rating: 3 Verified, 2 Playable, 1 Unsupported, 0 or null unknown. */
  deck: number | null;
  tags: number[];
  /** Image versions for cache-busting URLs; null when there is no artwork. */
  img: { capsule: string | null; header: string | null };
}

export interface LibraryCollection {
  id: string;
  name: string;
  kind: string;
  /** Owned games in it; null when a dynamic collection can't be evaluated. */
  members: number[] | null;
}

export interface LibraryListing {
  games: LibraryGame[];
  collections: LibraryCollection[];
  /** Names of the tags that appear in the library. */
  tags: Record<number, string>;
}

/** The whole library in one response; the browser sorts and filters it. */
export function libraryListing(db: Db, steamId: string, versions: (appid: number, items: string | null) => LibraryGame["img"]): LibraryListing {
  const rows = db
    .prepare(
      `SELECT o.appid, a.name, a.type, o.playtime_minutes, o.last_played, a.tag_ids_json, a.items_json, a.category_ids_json, a.deck_compat,
         i.hastily, i.normally, i.submissions, i.coop_json
       FROM owned_games o JOIN apps a ON a.appid = o.appid LEFT JOIN igdb i ON i.appid = o.appid WHERE o.steamid = ? ORDER BY a.name COLLATE NOCASE`,
    )
    .all(steamId) as {
    appid: number;
    name: string;
    type: string | null;
    playtime_minutes: number;
    last_played: number | null;
    tag_ids_json: string | null;
    items_json: string | null;
    category_ids_json: string | null;
    deck_compat: number | null;
    hastily: number | null;
    normally: number | null;
    submissions: number | null;
    coop_json: string | null;
  }[];

  const seenTags = new Set<number>();
  const games = rows.map((r): LibraryGame => {
    const tags = r.tag_ids_json ? (JSON.parse(r.tag_ids_json) as number[]) : [];
    for (const t of tags) seenTags.add(t);
    const item = r.items_json ? (JSON.parse(r.items_json) as StoreItem) : null;
    const release = item?.release?.original_release_date || item?.release?.steam_release_date || null;
    const seconds = filterTime(r);
    return {
      appid: r.appid,
      name: r.name,
      type: r.type,
      playtime: r.playtime_minutes,
      lastPlayed: r.last_played,
      release,
      time: seconds === null ? null : { seconds, submissions: r.submissions ?? 0 },
      reviews: reviewsOf(item),
      coop: mergeCoop(r.category_ids_json ? (JSON.parse(r.category_ids_json) as number[]) : null, parseCoop(r.coop_json)),
      deck: r.deck_compat,
      tags,
      img: versions(r.appid, r.items_json),
    };
  });

  const facts = loadAppFacts(db, steamId);
  const owned = new Set(games.map((g) => g.appid));
  const collections = collectionRows(db, steamId).map((r): LibraryCollection => {
    if (r.kind !== "dynamic") {
      return { id: r.id, name: r.name, kind: r.kind, members: [...manualMembers(r)].filter((id) => owned.has(id)) };
    }
    const result = evaluateDynamic(
      r.filter_json ? JSON.parse(r.filter_json) : null,
      JSON.parse(r.added_json) as number[],
      JSON.parse(r.removed_json) as number[],
      facts,
    );
    return { id: r.id, name: r.name, kind: r.kind, members: result.members ? [...result.members] : null };
  });

  const tags: Record<number, string> = {};
  if (seenTags.size) {
    for (const t of db.prepare("SELECT tagid, name FROM tags").all() as { tagid: number; name: string }[]) {
      if (seenTags.has(t.tagid)) tags[t.tagid] = t.name;
    }
  }
  return { games, collections, tags };
}

/** Store HTML to plain text: paragraphs kept, tags and entities removed. React escapes the rest. */
export function htmlToText(html: string, max = 4000): string {
  const text = html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|h[1-6]|li|ul|ol|div)>/gi, "\n")
    .replace(/<li[^>]*>/gi, "• ")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return text.length > max ? `${text.slice(0, max).trimEnd()}…` : text;
}

export interface GameDetail {
  appid: number;
  name: string;
  type: string | null;
  owned: boolean;
  playtime: number;
  lastPlayed: number | null;
  release: string | null;
  developers: string[];
  publishers: string[];
  shortDescription: string | null;
  about: string | null;
  genres: string[];
  tags: { id: number; name: string }[];
  collections: { id: string; name: string }[];
  screenshots: { index: number; full: string }[];
  metacritic: number | null;
  website: string | null;
  /** Steam Deck rating: 3 Verified, 2 Playable, 1 Unsupported, 0 or null unknown. */
  deckCompat: number | null;
  img: LibraryGame["img"] & { hero: string | null };
  /** IGDB's average times; null when it has none. */
  time: GameTime | null;
  coop: Coop | null;
  reviews: Reviews | null;
  /** False until the store page has been fetched. */
  storeLoaded: boolean;
}

export function gameDetail(
  db: Db,
  steamId: string,
  appid: number,
  versions: (appid: number, items: string | null) => GameDetail["img"],
): GameDetail | null {
  const r = db
    .prepare(
      `SELECT a.appid, a.name, a.type, a.tag_ids_json, a.items_json, a.store_json, a.deck_compat, a.category_ids_json,
         i.hastily, i.normally, i.completely, i.submissions, i.coop_json, o.playtime_minutes, o.last_played, o.steamid
       FROM apps a LEFT JOIN igdb i ON i.appid = a.appid
       LEFT JOIN owned_games o ON o.appid = a.appid AND o.steamid = ? WHERE a.appid = ?`,
    )
    .get(steamId, appid) as
    | {
        appid: number;
        name: string;
        type: string | null;
        tag_ids_json: string | null;
        items_json: string | null;
        store_json: string | null;
        deck_compat: number | null;
        category_ids_json: string | null;
        hastily: number | null;
        normally: number | null;
        completely: number | null;
        submissions: number | null;
        coop_json: string | null;
        playtime_minutes: number | null;
        last_played: number | null;
        steamid: string | null;
      }
    | undefined;
  if (!r) return null;

  const items = r.items_json ? (JSON.parse(r.items_json) as StoreItem) : null;
  const store = r.store_json ? (JSON.parse(r.store_json) as ReturnType<typeof trimDetails>) : null;
  const tagIds = r.tag_ids_json ? (JSON.parse(r.tag_ids_json) as number[]) : [];
  const tagNames = new Map(
    (db.prepare(`SELECT tagid, name FROM tags WHERE tagid IN (${tagIds.map(() => "?").join(",") || "NULL"})`).all(...tagIds) as {
      tagid: number;
      name: string;
    }[]).map((t) => [t.tagid, t.name]),
  );

  const facts = loadAppFacts(db, steamId).filter((f) => f.appid === appid);
  const collections = collectionRows(db, steamId)
    .filter((c) => {
      if (c.kind !== "dynamic") return manualMembers(c).has(appid);
      const res = evaluateDynamic(c.filter_json ? JSON.parse(c.filter_json) : null, JSON.parse(c.added_json), JSON.parse(c.removed_json), facts);
      return res.members?.has(appid) ?? false;
    })
    .map((c) => ({ id: c.id, name: c.name }));

  const releaseUnix = items?.release?.original_release_date || items?.release?.steam_release_date;
  return {
    appid,
    name: r.name,
    type: r.type,
    owned: r.steamid !== null,
    playtime: r.playtime_minutes ?? 0,
    lastPlayed: r.last_played,
    time: gameTime(r),
    coop: mergeCoop(r.category_ids_json ? (JSON.parse(r.category_ids_json) as number[]) : null, parseCoop(r.coop_json)),
    reviews: reviewsOf(items),
    release: store?.release_date?.date ?? (releaseUnix ? new Date(releaseUnix * 1000).toISOString().slice(0, 10) : null),
    developers: store?.developers ?? items?.basic_info?.developers?.map((d) => d.name) ?? [],
    publishers: store?.publishers ?? items?.basic_info?.publishers?.map((p) => p.name) ?? [],
    shortDescription: store?.short_description ? htmlToText(store.short_description, 600) : (items?.basic_info?.short_description ?? null),
    about: store?.about_the_game ? htmlToText(store.about_the_game) : null,
    genres: store?.genres?.map((g) => g.description) ?? [],
    tags: tagIds.filter((id) => tagNames.has(id)).map((id) => ({ id, name: tagNames.get(id)! })),
    collections,
    screenshots: (store?.screenshots ?? []).map((s, index) => ({ index, full: s.path_full })),
    metacritic: store?.metacritic?.score ?? null,
    website: store?.website ?? null,
    deckCompat: r.deck_compat,
    img: versions(appid, r.items_json),
    storeLoaded: store !== null,
  };
}
