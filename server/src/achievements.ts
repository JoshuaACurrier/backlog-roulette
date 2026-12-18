import type { Db } from "./db.js";
import { imageVersion } from "./images.js";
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
    iconV: icon ? imageVersion([icon]) : null,
    iconGrayV: iconGray ? imageVersion([iconGray]) : null,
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

  private async refresh(appid: number, now: number): Promise<Achievements> {
    let stored: Stored;
    try {
      const player = await getPlayerAchievements(this.apiKey, this.steamId, appid);
      // Icons, hidden flags and rarity are extras: the list still works without them.
      const [schema, global] = player?.length
        ? await Promise.all([getAchievementSchema(this.apiKey, appid).catch(() => []), getGlobalAchievementPercentages(appid).catch(() => new Map())])
        : [[], new Map<string, number>()];
      stored = combineAchievements(player, schema, global);
    } catch (err) {
      const message = err instanceof SteamApiError ? err.message : "Steam couldn't be reached";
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
