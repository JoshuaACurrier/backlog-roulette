import type { Db } from "./db.js";

/** The tier list: every owned game can sit in one tier, or none. */

export const TIERS = ["s", "a", "b", "c", "d", "f", "never"] as const;
export type Tier = (typeof TIERS)[number];

export const isTier = (x: unknown): x is Tier => typeof x === "string" && (TIERS as readonly string[]).includes(x);

export interface TierEntry {
  appid: number;
  tier: Tier;
  placedAt: number;
  /** Order within the tier, from 0. */
  position: number;
}

const nowSeconds = () => Math.floor(Date.now() / 1000);

export function listTiers(db: Db, steamId: string): TierEntry[] {
  return db
    .prepare("SELECT appid, tier, placed_at AS placedAt, position FROM tiers WHERE steamid = ? ORDER BY tier, position, appid")
    .all(steamId) as unknown as TierEntry[];
}

export function tierOf(db: Db, steamId: string, appid: number): Tier | null {
  const r = db.prepare("SELECT tier FROM tiers WHERE steamid = ? AND appid = ?").get(steamId, appid) as { tier: Tier } | undefined;
  return r?.tier ?? null;
}

/**
 * Where a game goes within its tier: before another game in it, at the end (null), or,
 * when left out, at the front.
 */
export type TierPlace = { before?: number | null };

/**
 * Puts an owned game in a tier, at the given place. Setting the tier it already has, with
 * no place, changes nothing. placed_at records when it last changed tier. False when the
 * game isn't owned.
 */
export function setTier(db: Db, steamId: string, appid: number, tier: Tier, now = nowSeconds(), place: TierPlace = {}): boolean {
  const owned = db.prepare("SELECT 1 FROM owned_games WHERE steamid = ? AND appid = ?").get(steamId, appid);
  if (!owned) return false;
  const current = tierOf(db, steamId, appid);
  if (current === tier && place.before === undefined) return true;

  db.exec("BEGIN");
  try {
    const order = (
      db
        .prepare("SELECT appid FROM tiers WHERE steamid = ? AND tier = ? AND appid <> ? ORDER BY position, appid")
        .all(steamId, tier, appid) as { appid: number }[]
    ).map((r) => r.appid);
    const at =
      place.before === undefined ? 0 : place.before === null || !order.includes(place.before) ? order.length : order.indexOf(place.before);
    order.splice(at, 0, appid);
    db.prepare(
      `INSERT INTO tiers (steamid, appid, tier, placed_at, position) VALUES (?, ?, ?, ?, 0)
       ON CONFLICT (steamid, appid) DO UPDATE SET tier = excluded.tier,
         placed_at = CASE WHEN tiers.tier = excluded.tier THEN tiers.placed_at ELSE excluded.placed_at END`,
    ).run(steamId, appid, tier, now);
    const renumber = db.prepare("UPDATE tiers SET position = ? WHERE steamid = ? AND appid = ?");
    order.forEach((id, i) => renumber.run(i, steamId, id));
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  return true;
}

export function clearTier(db: Db, steamId: string, appid: number): boolean {
  return Number(db.prepare("DELETE FROM tiers WHERE steamid = ? AND appid = ?").run(steamId, appid).changes) > 0;
}
