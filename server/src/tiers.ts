import type { Db } from "./db.js";

/** The tier list: every owned game can sit in one tier, or none. */

export const TIERS = ["s", "a", "b", "c", "f", "never"] as const;
export type Tier = (typeof TIERS)[number];

export const isTier = (x: unknown): x is Tier => typeof x === "string" && (TIERS as readonly string[]).includes(x);

export interface TierEntry {
  appid: number;
  tier: Tier;
  placedAt: number;
}

const nowSeconds = () => Math.floor(Date.now() / 1000);

export function listTiers(db: Db, steamId: string): TierEntry[] {
  return db
    .prepare("SELECT appid, tier, placed_at AS placedAt FROM tiers WHERE steamid = ? ORDER BY placed_at DESC, appid")
    .all(steamId) as unknown as TierEntry[];
}

export function tierOf(db: Db, steamId: string, appid: number): Tier | null {
  const r = db.prepare("SELECT tier FROM tiers WHERE steamid = ? AND appid = ?").get(steamId, appid) as { tier: Tier } | undefined;
  return r?.tier ?? null;
}

/**
 * Puts an owned game in a tier. Moving it to another tier makes it the newest there;
 * setting the tier it already has changes nothing. False when the game isn't owned.
 */
export function setTier(db: Db, steamId: string, appid: number, tier: Tier, now = nowSeconds()): boolean {
  const owned = db.prepare("SELECT 1 FROM owned_games WHERE steamid = ? AND appid = ?").get(steamId, appid);
  if (!owned) return false;
  db.prepare(
    `INSERT INTO tiers (steamid, appid, tier, placed_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (steamid, appid) DO UPDATE SET tier = excluded.tier, placed_at = excluded.placed_at
     WHERE tiers.tier <> excluded.tier`,
  ).run(steamId, appid, tier, now);
  return true;
}

export function clearTier(db: Db, steamId: string, appid: number): boolean {
  return Number(db.prepare("DELETE FROM tiers WHERE steamid = ? AND appid = ?").run(steamId, appid).changes) > 0;
}
