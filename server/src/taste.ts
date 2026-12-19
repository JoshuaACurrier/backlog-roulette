import type { Db } from "./db.js";
import type { Tier } from "./tiers.js";

/**
 * Taste-weighted spins (docs/DESIGN.md, "Taste"). The tier list says which games you rate;
 * their Steam tags say what those games are. A tag's affinity is how far above or below
 * your average tier the games carrying it sit, shrunk toward zero when few games carry it.
 * A backlog game's score is the sum of its top tags' affinities, and its chance in the
 * spin grows with that score, within limits, so the wheel leans rather than decides.
 */

export const TIER_SCORE: Record<Tier, number> = { s: 3, a: 2, b: 0.5, c: -0.5, d: -1.25, f: -2, never: -3 };
/** Steam lists tags by votes; past the first ten they say little about a game. */
const TOP_TAGS = 10;
/** Pretend every tag also appears on this many average games: one S game proves little. */
const SMOOTHING = 3;
/** How strongly a game's score bends its odds, and the limits on that. */
const LEAN = 0.7;
const MIN_WEIGHT = 0.2;
const MAX_WEIGHT = 5;
export const MIN_RANKED = 10;

export interface TasteModel {
  ranked: number;
  affinity: Map<number, number>;
}

export class TasteError extends Error {}

export function rankedCount(db: Db, steamId: string): number {
  return (db.prepare("SELECT COUNT(*) AS n FROM tiers WHERE steamid = ?").get(steamId) as { n: number }).n;
}

export function tasteModel(db: Db, steamId: string): TasteModel {
  const rows = db
    .prepare("SELECT t.tier, a.tag_ids_json FROM tiers t JOIN apps a ON a.appid = t.appid WHERE t.steamid = ?")
    .all(steamId) as { tier: Tier; tag_ids_json: string | null }[];
  const affinity = new Map<number, number>();
  if (!rows.length) return { ranked: 0, affinity };
  const mean = rows.reduce((s, r) => s + TIER_SCORE[r.tier], 0) / rows.length;
  const sums = new Map<number, { sum: number; n: number }>();
  for (const r of rows) {
    const d = TIER_SCORE[r.tier] - mean;
    for (const tag of topTags(r.tag_ids_json)) {
      const e = sums.get(tag) ?? { sum: 0, n: 0 };
      e.sum += d;
      e.n++;
      sums.set(tag, e);
    }
  }
  for (const [tag, e] of sums) affinity.set(tag, e.sum / (e.n + SMOOTHING));
  return { ranked: rows.length, affinity };
}

function topTags(json: string | null): number[] {
  return json ? (JSON.parse(json) as number[]).slice(0, TOP_TAGS) : [];
}

export function tasteScore(tags: number[], model: TasteModel): number {
  return tags.slice(0, TOP_TAGS).reduce((s, t) => s + (model.affinity.get(t) ?? 0), 0);
}

/** The tags that pull a game toward you most (or away, with sign -1), strongest first. */
export function strongestTags(tags: number[], model: TasteModel, sign: 1 | -1, n = 3): number[] {
  return tags
    .slice(0, TOP_TAGS)
    .map((t) => ({ t, a: (model.affinity.get(t) ?? 0) * sign }))
    .filter((x) => x.a > 0.15)
    .sort((x, y) => y.a - x.a)
    .slice(0, n)
    .map((x) => x.t);
}

/**
 * Relative spin weights for the given games (1 is an average game's chance): scores are
 * standardized across the pool, so a game one deviation above the rest gets about twice
 * an average game's chance, two deviations about four times, capped both ways.
 */
export function tasteWeights(games: { tags: number[] }[], model: TasteModel): number[] {
  const scores = games.map((g) => tasteScore(g.tags, model));
  const mean = scores.reduce((s, x) => s + x, 0) / (scores.length || 1);
  const sd = Math.sqrt(scores.reduce((s, x) => s + (x - mean) ** 2, 0) / (scores.length || 1));
  const raw = scores.map((x) => (sd > 0 ? Math.min(MAX_WEIGHT, Math.max(MIN_WEIGHT, Math.exp((LEAN * (x - mean)) / sd))) : 1));
  const avg = raw.reduce((s, x) => s + x, 0) / (raw.length || 1);
  return raw.map((w) => w / avg);
}

/** A weighted pick using a uniform integer draw, so seeded spins stay reproducible. */
export function weightedIndex(weights: number[], draw: (n: number) => number): number {
  const ints = weights.map((w) => Math.max(1, Math.round(w * 1000)));
  const total = ints.reduce((s, x) => s + x, 0);
  let r = draw(total);
  for (let i = 0; i < ints.length; i++) {
    if (r < ints[i]) return i;
    r -= ints[i];
  }
  return ints.length - 1;
}
