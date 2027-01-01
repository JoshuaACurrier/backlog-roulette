import type { Db } from "./db.js";
import { sleep } from "./sync/store.js";
import { achievementIconCandidates, imageVersion } from "./images.js";
import {
  getAchievementSchema,
  getGlobalAchievementPercentages,
  getPlayerAchievements,
  SteamApiError,
  type PlayerAchievement,
  type SchemaAchievement,
} from "./steam/api.js";

/**
 * A game's achievements for the game page: fetched from Steam when the page asks, kept
 * for a day (a week for games without any), and served stale when Steam is down.
 * Icons go through the image cache as "ach" (unlocked) and "achgray" (locked), indexed by
 * position in the stored list.
 */

const DAY = 24 * 60 * 60;
const KEEP_FOR = DAY;
const KEEP_NONE_FOR = 7 * DAY;

export interface StoredAchievement {
  apiName: string;
  name: string;
  description: string;
  hidden: boolean;
  icon: string | null;
  iconGray: string | null;
  achieved: boolean;
  unlockTime: number | null;
  /** Share of all players who have it, in percent. */
  percent: number | null;
}

interface Stored {
  /** False when the game has no achievements. */
  has: boolean;
  items: StoredAchievement[];
}

export interface AchievementView extends Omit<StoredAchievement, "icon" | "iconGray"> {
  /** Cache version for /api/img/:appid/ach|achgray/:index. */
  iconV: string | null;
  iconGrayV: string | null;
  index: number;
}

export interface Achievements {
  appid: number;
  has: boolean;
  total: number;
  unlocked: number;
  items: AchievementView[];
  fetchedAt: number;
  /** Set when Steam couldn't be reached and this is the last good copy. */
  stale?: string;
}

const nowSeconds = () => Math.floor(Date.now() / 1000);

export function combineAchievements(player: PlayerAchievement[] | null, schema: SchemaAchievement[], global: Map<string, number>): Stored {
  if (!player || !player.length) return { has: false, items: [] };
  const defs = new Map(schema.map((d) => [d.name, d]));
  return {
    has: true,
    items: player.map((p) => {
      const d = defs.get(p.apiname);
      const pct = global.get(p.apiname);
      return {
        apiName: p.apiname,
        name: p.name || d?.displayName || p.apiname,
        description: p.description || d?.description || "",
        hidden: d?.hidden === 1,
        icon: d?.icon ?? null,
        iconGray: d?.icongray ?? null,
        achieved: p.achieved === 1,
        unlockTime: p.achieved === 1 && p.unlocktime > 0 ? p.unlocktime : null,
        percent: pct !== undefined && Number.isFinite(pct) ? Math.round(pct * 10) / 10 : null,
      };
    }),
  };
}

function view(appid: number, stored: Stored, fetchedAt: number, stale?: string): Achievements {
  const items = stored.items.map(({ icon, iconGray, ...rest }, index) => ({
    ...rest,
    index,
    iconV: imageVersion(achievementIconCandidates(icon)),
    iconGrayV: imageVersion(achievementIconCandidates(iconGray)),
  }));
  return {
    appid,
    has: stored.has,
    total: items.length,
    unlocked: items.filter((a) => a.achieved).length,
    items,
    fetchedAt,
    ...(stale ? { stale } : {}),
  };
}

export class AchievementsError extends Error {}

/** One store per account, so two requests for a game share a fetch. */
export class AchievementStores {
  private stores = new Map<string, AchievementStore>();

  constructor(
    private db: Db,
    private apiKey: string,
  ) {}

  for(steamId: string): AchievementStore {
    let store = this.stores.get(steamId);
    if (!store) this.stores.set(steamId, (store = new AchievementStore(this.db, this.apiKey, steamId)));
    return store;
  }
}

/** The crawl gives up after this many games fail in a row (a private profile fails them all). */
const CRAWL_MAX_FAILURES = 5;

export interface CrawlResult {
  /** Games played since the cutoff whose achievements were missing or older than their last play. */
  due: number;
  fetched: number;
  failed: number;
}

export class AchievementStore {
  private inFlight = new Map<number, Promise<Achievements>>();

  constructor(
    private db: Db,
    private apiKey: string,
    private steamId: string,
  ) {}

  private row(appid: number): { fetched_at: number; data_json: string } | undefined {
    return this.db.prepare("SELECT fetched_at, data_json FROM achievements WHERE steamid = ? AND appid = ?").get(this.steamId, appid) as
      | { fetched_at: number; data_json: string }
      | undefined;
  }

  /** From the cache while fresh, otherwise from Steam (one fetch at a time per game). */
  async get(appid: number, now = nowSeconds()): Promise<Achievements> {
    const row = this.row(appid);
    if (row) {
      const stored = JSON.parse(row.data_json) as Stored;
      if (now - row.fetched_at < (stored.has ? KEEP_FOR : KEEP_NONE_FOR)) return view(appid, stored, row.fetched_at);
    }
    let pending = this.inFlight.get(appid);
    if (!pending) {
      pending = this.refresh(appid, now).finally(() => this.inFlight.delete(appid));
      this.inFlight.set(appid, pending);
    }
    return pending;
  }

  /**
   * For Wrapped: fetches achievements for every game played since `since` (seconds) that
   * has none stored, or whose copy predates its last play. Newest plays first, one game at
   * a time with a pause between. Throws after several failures in a row.
   */
  async crawlPlayed(since: number, opts: { signal?: AbortSignal; delayMs?: number; now?: () => number } = {}): Promise<CrawlResult> {
    const due = this.db
      .prepare(
        `SELECT o.appid FROM owned_games o JOIN apps a ON a.appid = o.appid
         LEFT JOIN achievements x ON x.steamid = o.steamid AND x.appid = o.appid
         WHERE o.steamid = ? AND o.last_played >= ? AND (a.type IS NULL OR a.type IN ('game', 'mod'))
           AND (x.fetched_at IS NULL OR x.fetched_at < o.last_played)
         ORDER BY o.last_played DESC`,
      )
      .all(this.steamId, since) as { appid: number }[];
    const result: CrawlResult = { due: due.length, fetched: 0, failed: 0 };
    let streak = 0;
    for (const [i, { appid }] of due.entries()) {
      if (opts.signal?.aborted) throw opts.signal.reason;
      if (i > 0) await sleep(opts.delayMs ?? 1500, opts.signal);
      try {
        await this.refresh(appid, opts.now?.() ?? nowSeconds(), opts.signal, true);
        result.fetched++;
        streak = 0;
      } catch (err) {
        if (opts.signal?.aborted) throw err;
        result.failed++;
        if (++streak >= CRAWL_MAX_FAILURES) {
          throw new Error(`achievements: ${streak} games failed in a row (${err instanceof Error ? err.message : String(err)})`);
        }
      }
    }
    return result;
  }

  /** `strict`: throw on failure even when an older copy exists (the crawl counts it as failed). */
  private async refresh(appid: number, now: number, signal?: AbortSignal, strict = false): Promise<Achievements> {
    let stored: Stored;
    try {
      const player = await getPlayerAchievements(this.apiKey, this.steamId, appid, signal);
      // Icons, hidden flags and rarity are extras: the list still works without them.
      const [schema, global] = player?.length
        ? await Promise.all([getAchievementSchema(this.apiKey, appid, signal).catch(() => []), getGlobalAchievementPercentages(appid, signal).catch(() => new Map())])
        : [[], new Map<string, number>()];
      stored = combineAchievements(player, schema, global);
    } catch (err) {
      if (signal?.aborted) throw err;
      const message = err instanceof SteamApiError ? err.message : "Steam couldn't be reached";
      if (strict) throw new AchievementsError(message);
      const row = this.row(appid);
      if (row) return view(appid, JSON.parse(row.data_json) as Stored, row.fetched_at, message);
      throw new AchievementsError(message);
    }
    this.db
      .prepare(
        `INSERT INTO achievements (steamid, appid, fetched_at, data_json) VALUES (?, ?, ?, ?)
         ON CONFLICT (steamid, appid) DO UPDATE SET fetched_at = excluded.fetched_at, data_json = excluded.data_json`,
      )
      .run(this.steamId, appid, now, JSON.stringify(stored));
    return view(appid, stored, now);
  }
}
