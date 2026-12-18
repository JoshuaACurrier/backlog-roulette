import type { Db } from "../db.js";
import {
  getAppDetails,
  getStoreItems,
  getTagList,
  STORE_ITEMS_BATCH,
  STORE_TYPES,
  SteamApiError,
  type AppDetails,
  type StoreItem,
} from "../steam/api.js";

const DAY = 24 * 60 * 60;
/** Store data older than this is fetched again. */
export const STORE_STALE_AFTER = 30 * DAY;

export interface CrawlOptions {
  signal?: AbortSignal;
  /** Pause between requests. */
  delayMs?: number;
  /** Pause after Steam says "too many requests". */
  backoffMs?: number;
  now?: () => number;
}

const nowSeconds = () => Math.floor(Date.now() / 1000);

/** setTimeout as a promise that rejects at once when the signal aborts. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Rate-limit waits before a crawl gives up until its next run. */
export const MAX_BACKOFFS = 6;

/** Runs `fn`, waiting `backoffMs` and trying again whenever Steam rate limits it. */
async function withBackoff<T>(fn: () => Promise<T>, opts: CrawlOptions): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const limited = err instanceof SteamApiError && (err.status === 429 || err.status === 403);
      if (!limited || attempt >= MAX_BACKOFFS) throw err;
      await sleep(opts.backoffMs ?? 5 * 60_000, opts.signal);
    }
  }
}

function storeType(item: StoreItem): string | null {
  if (typeof item.type !== "number") return null;
  return STORE_TYPES[item.type] ?? `type-${item.type}`;
}

function categoryIds(item: StoreItem): number[] {
  const c = item.categories ?? {};
  return [...(c.supported_player_categoryids ?? []), ...(c.feature_categoryids ?? []), ...(c.controller_categoryids ?? [])];
}

/**
 * Fast pass: type, tags, categories, artwork and release date for every owned app whose
 * store data is missing or stale, 50 apps a request. Restart-safe: progress is the
 * items_fetched_at column, and each batch is written in one transaction.
 */
export async function crawlStoreItems(db: Db, opts: CrawlOptions = {}): Promise<{ fetched: number }> {
  const now = opts.now ?? nowSeconds;
  const pending = (
    db
      .prepare(
        `SELECT DISTINCT a.appid FROM apps a JOIN owned_games o ON o.appid = a.appid
         WHERE a.items_fetched_at IS NULL OR a.items_fetched_at < ? ORDER BY a.appid`,
      )
      .all(now() - STORE_STALE_AFTER) as { appid: number }[]
  ).map((r) => r.appid);

  const update = db.prepare(
    `UPDATE apps SET type = ?, tag_ids_json = ?, category_ids_json = ?, deck_compat = ?, items_json = ?, items_fetched_at = ? WHERE appid = ?`,
  );
  // Delisted apps: remember that we asked, keep what we knew.
  const markEmpty = db.prepare(`UPDATE apps SET items_fetched_at = ? WHERE appid = ?`);

  let fetched = 0;
  for (let i = 0; i < pending.length; i += STORE_ITEMS_BATCH) {
    if (i > 0) await sleep(opts.delayMs ?? 1000, opts.signal);
    const batch = pending.slice(i, i + STORE_ITEMS_BATCH);
    const items = await withBackoff(() => getStoreItems(batch, opts.signal), opts);
    opts.signal?.throwIfAborted();
    const byId = new Map(items.map((it) => [it.appid ?? it.id, it]));
    const t = now();
    db.exec("BEGIN");
    try {
      for (const appid of batch) {
        const item = byId.get(appid);
        if (item && item.success === 1) {
          const { best_purchase_option: _price, ...keep } = item;
          update.run(
            storeType(item),
            JSON.stringify(item.tagids ?? item.tags?.map((x) => x.tagid) ?? []),
            JSON.stringify(categoryIds(item)),
            item.platforms?.steam_deck_compat_category ?? null,
            JSON.stringify(keep),
            t,
            appid,
          );
        } else {
          markEmpty.run(t, appid);
        }
      }
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
    fetched += batch.length;
  }
  return { fetched };
}

/** Refreshes tag names when there are none or they are a month old. */
export async function refreshTagNames(db: Db, lastRefreshed: number | null, opts: CrawlOptions = {}): Promise<number | null> {
  const now = (opts.now ?? nowSeconds)();
  const count = (db.prepare("SELECT COUNT(*) AS n FROM tags").get() as { n: number }).n;
  if (count > 0 && lastRefreshed && now - lastRefreshed < STORE_STALE_AFTER) return null;
  const tags = await withBackoff(() => getTagList(opts.signal), opts);
  opts.signal?.throwIfAborted();
  if (!tags.length) return null;
  const insert = db.prepare("INSERT INTO tags (tagid, name) VALUES (?, ?) ON CONFLICT (tagid) DO UPDATE SET name = excluded.name");
  db.exec("BEGIN");
  try {
    for (const t of tags) insert.run(t.tagid, t.name);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  return tags.length;
}

/** The parts of a store page the app shows; the rest (HTML blobs, prices, requirements) is dropped. */
export function trimDetails(d: AppDetails) {
  return {
    type: d.type,
    short_description: d.short_description,
    about_the_game: d.about_the_game,
    developers: d.developers,
    publishers: d.publishers,
    genres: d.genres,
    categories: d.categories,
    screenshots: d.screenshots?.slice(0, 12),
    release_date: d.release_date,
    metacritic: d.metacritic,
    website: d.website,
    achievements_total: d.achievements?.total,
  };
}

/**
 * Slow pass: full store pages (description, screenshots, genres) for games, one request
 * every `delayMs` (default 1.5 s) to stay under Valve's ~200 requests per 5 minutes.
 * Only games and mods; DLC, soundtracks, software and playtests are skipped. Restart-safe through store_fetched_at.
 */
export async function crawlAppDetails(db: Db, opts: CrawlOptions = {}): Promise<{ fetched: number }> {
  const now = opts.now ?? nowSeconds;
  const pending = (
    db
      .prepare(
        `SELECT DISTINCT a.appid FROM apps a JOIN owned_games o ON o.appid = a.appid
         WHERE (a.type IN ('game', 'mod') OR a.type IS NULL) AND a.items_fetched_at IS NOT NULL
           AND (a.store_fetched_at IS NULL OR a.store_fetched_at < ?)
         ORDER BY o.playtime_minutes = 0 DESC, a.appid`,
      )
      .all(now() - STORE_STALE_AFTER) as { appid: number }[]
  ).map((r) => r.appid);

  // A page that has gone (delisted) keeps the details we had.
  const save = db.prepare("UPDATE apps SET store_json = COALESCE(?, store_json), store_fetched_at = ? WHERE appid = ?");
  let fetched = 0;
  for (const [i, appid] of pending.entries()) {
    if (i > 0) await sleep(opts.delayMs ?? 1500, opts.signal);
    const details = await withBackoff(() => getAppDetails(appid, opts.signal), opts);
    opts.signal?.throwIfAborted();
    save.run(details ? JSON.stringify(trimDetails(details)) : null, now(), appid);
    fetched++;
  }
  return { fetched };
}
