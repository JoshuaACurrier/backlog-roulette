import { createHash, randomInt } from "node:crypto";
import type { Db } from "./db.js";
import { PLAYABLE_TYPES } from "./steam/api.js";
import { defaultExcludedCollectionIds, type SteamCollection } from "./steam/collections.js";
import { evaluateDynamic } from "./steam/dynamic.js";
import { imageVersions } from "./images.js";
import { loadAppFacts } from "./library.js";

/**
 * The backlog randomizer (docs/DESIGN.md, "Randomizer pool"):
 *   1. owned games with playtime at or under the threshold,
 *   2. that are games (or mods, or delisted),
 *   3. minus the excluded collections (Hidden among them unless "include hidden" is on),
 *   4. minus the games marked Never, those marked Not tonight until it expires, and
 *      those in the tier list's Never again tier,
 *   5. narrowed by the spin's filters: VR-only games out, one collection, and tags
 *      (any or all of them).
 *
 * A spin with a seed phrase is reproducible: the same phrase on the same pool picks the
 * same game (see seededDraws).
 */

const DAY = 24 * 60 * 60;
const nowSeconds = () => Math.floor(Date.now() / 1000);

// --- Settings ---

export interface RandomizerSettings {
  /** Collections whose games are never offered. Defaults to the auto-detected ones. */
  excludedCollectionIds: string[];
  /** Whether excludedCollectionIds is the user's own choice rather than the default. */
  excludedCustomized: boolean;
  /** Games played this many minutes or fewer still count as unplayed. */
  playtimeThresholdMinutes: number;
  /** How long "Not tonight" keeps a game out of the pool. */
  notTonightDays: number;
}

interface CollectionRow {
  id: string;
  name: string;
  kind: "manual" | "dynamic";
  added_json: string;
  removed_json: string;
  filter_json: string | null;
}

function collectionRows(db: Db, steamId: string): CollectionRow[] {
  return db
    .prepare("SELECT id, name, kind, added_json, removed_json, filter_json FROM collections WHERE steamid = ? ORDER BY name COLLATE NOCASE")
    .all(steamId) as unknown as CollectionRow[];
}

function asSteamCollections(rows: CollectionRow[]): SteamCollection[] {
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    kind: r.kind,
    added: [],
    removed: [],
    filterSpec: r.filter_json ? JSON.parse(r.filter_json) : null,
    builtin: r.id === "favorite" || r.id === "hidden",
  }));
}

export function getSettings(db: Db, steamId: string): RandomizerSettings {
  const stored = new Map(
    (db.prepare("SELECT key, value_json FROM settings WHERE steamid = ?").all(steamId) as { key: string; value_json: string }[]).map(
      (r) => [r.key, JSON.parse(r.value_json) as unknown],
    ),
  );
  const excluded = stored.get("excludedCollectionIds");
  return {
    excludedCollectionIds: Array.isArray(excluded)
      ? (excluded as string[])
      : defaultExcludedCollectionIds(asSteamCollections(collectionRows(db, steamId))),
    excludedCustomized: Array.isArray(excluded),
    playtimeThresholdMinutes: typeof stored.get("playtimeThresholdMinutes") === "number" ? (stored.get("playtimeThresholdMinutes") as number) : 0,
    notTonightDays: typeof stored.get("notTonightDays") === "number" ? (stored.get("notTonightDays") as number) : 7,
  };
}

export class SettingsError extends Error {}

/** Saves the given settings; `excludedCollectionIds: null` goes back to the auto-detected default. */
export function saveSettings(
  db: Db,
  steamId: string,
  patch: { excludedCollectionIds?: string[] | null; playtimeThresholdMinutes?: number; notTonightDays?: number },
): RandomizerSettings {
  const upsert = db.prepare(
    "INSERT INTO settings (steamid, key, value_json) VALUES (?, ?, ?) ON CONFLICT (steamid, key) DO UPDATE SET value_json = excluded.value_json",
  );
  const check = (ok: boolean, msg: string) => {
    if (!ok) throw new SettingsError(msg);
  };
  if (patch.excludedCollectionIds !== undefined) {
    if (patch.excludedCollectionIds === null) {
      db.prepare("DELETE FROM settings WHERE steamid = ? AND key = 'excludedCollectionIds'").run(steamId);
    } else {
      check(
        Array.isArray(patch.excludedCollectionIds) && patch.excludedCollectionIds.every((x) => typeof x === "string"),
        "excludedCollectionIds must be a list of collection IDs",
      );
      upsert.run(steamId, "excludedCollectionIds", JSON.stringify([...new Set(patch.excludedCollectionIds)]));
    }
  }
  if (patch.playtimeThresholdMinutes !== undefined) {
    const v = patch.playtimeThresholdMinutes;
    check(Number.isInteger(v) && v >= 0 && v <= 600, "playtimeThresholdMinutes must be a whole number from 0 to 600");
    upsert.run(steamId, "playtimeThresholdMinutes", JSON.stringify(v));
  }
  if (patch.notTonightDays !== undefined) {
    const v = patch.notTonightDays;
    check(Number.isInteger(v) && v >= 1 && v <= 365, "notTonightDays must be a whole number from 1 to 365");
    upsert.run(steamId, "notTonightDays", JSON.stringify(v));
  }
  return getSettings(db, steamId);
}

// --- Pool ---

export interface SpinFilters {
  /** Only games with these tags. */
  tags?: number[];
  /** "any" (default): at least one of the tags; "all": every one. */
  tagMode?: "any" | "all";
  /** Only games in this collection. */
  collection?: string;
  /** Offer games in Hidden too. */
  includeHidden?: boolean;
  /** Leave out games that need a headset (Steam's "VR Only" category). */
  excludeVr?: boolean;
  /** A phrase that decides the spin instead of chance (spins only, not the pool). */
  seed?: string;
}

/** Steam store category "VR Only". "VR Supported" (53) games play fine without a headset. */
export const VR_ONLY_CATEGORY = 54;

export interface PoolGame {
  appid: number;
  name: string;
  tags: number[];
}

export interface Pool {
  games: PoolGame[];
  /** Tag counts among the pool before the tag filter, so the picker shows what's there. */
  tagCounts: Map<number, number>;
  /** Excluded collections that couldn't be evaluated (dynamic ones with unknown filters). */
  skippedExclusions: string[];
}

function collectionMembers(row: CollectionRow, facts: ReturnType<typeof loadAppFacts>): Set<number> | null {
  if (row.kind !== "dynamic") {
    const removed = new Set(JSON.parse(row.removed_json) as number[]);
    return new Set((JSON.parse(row.added_json) as number[]).filter((id) => !removed.has(id)));
  }
  const r = evaluateDynamic(row.filter_json ? JSON.parse(row.filter_json) : null, JSON.parse(row.added_json), JSON.parse(row.removed_json), facts);
  return r.members;
}

export function buildPool(db: Db, steamId: string, filters: SpinFilters = {}, now = nowSeconds()): Pool {
  const settings = getSettings(db, steamId);
  const rows = db
    .prepare(
      `SELECT o.appid, a.name, a.type, o.playtime_minutes, a.tag_ids_json, a.category_ids_json FROM owned_games o JOIN apps a ON a.appid = o.appid
       WHERE o.steamid = ? AND o.playtime_minutes <= ? ORDER BY o.appid`,
    )
    .all(steamId, settings.playtimeThresholdMinutes) as {
    appid: number;
    name: string;
    type: string | null;
    playtime_minutes: number;
    tag_ids_json: string | null;
    category_ids_json: string | null;
  }[];

  const collections = collectionRows(db, steamId);
  const facts = loadAppFacts(db, steamId);
  const out = new Set<number>();
  const skippedExclusions: string[] = [];
  const excludedIds = new Set(settings.excludedCollectionIds);
  if (filters.includeHidden) excludedIds.delete("hidden");
  for (const c of collections) {
    if (!excludedIds.has(c.id)) continue;
    const members = collectionMembers(c, facts);
    if (!members) skippedExclusions.push(c.name);
    else for (const id of members) out.add(id);
  }
  const marks = db.prepare("SELECT appid FROM exclusions WHERE steamid = ? AND (until IS NULL OR until > ?)").all(steamId, now) as {
    appid: number;
  }[];
  for (const m of marks) out.add(m.appid);
  const neverAgain = db.prepare("SELECT appid FROM tiers WHERE steamid = ? AND tier = 'never'").all(steamId) as { appid: number }[];
  for (const t of neverAgain) out.add(t.appid);

  let only: Set<number> | null = null;
  if (filters.collection) {
    const c = collections.find((x) => x.id === filters.collection);
    only = c ? (collectionMembers(c, facts) ?? new Set()) : new Set();
  }

  const base: PoolGame[] = [];
  for (const r of rows) {
    if (r.type !== null && !PLAYABLE_TYPES.includes(r.type)) continue;
    if (out.has(r.appid)) continue;
    if (only && !only.has(r.appid)) continue;
    if (filters.excludeVr && r.category_ids_json && (JSON.parse(r.category_ids_json) as number[]).includes(VR_ONLY_CATEGORY)) continue;
    base.push({ appid: r.appid, name: r.name, tags: r.tag_ids_json ? (JSON.parse(r.tag_ids_json) as number[]) : [] });
  }

  const tagCounts = new Map<number, number>();
  for (const g of base) for (const t of g.tags) tagCounts.set(t, (tagCounts.get(t) ?? 0) + 1);

  const tags = filters.tags?.filter((t) => Number.isInteger(t)) ?? [];
  const games = tags.length
    ? base.filter((g) => (filters.tagMode === "all" ? tags.every((t) => g.tags.includes(t)) : tags.some((t) => g.tags.includes(t))))
    : base;
  return { games, tagCounts, skippedExclusions };
}

// --- Spin ---

export interface SpinGame {
  appid: number;
  name: string;
  img: { capsule: string | null; header: string | null; hero: string | null };
}

export interface SpinResult {
  pickId: number;
  game: SpinGame;
  /** Games for the reel animation: the pick sits at pickIndex, with a few more after it. */
  reel: SpinGame[];
  pickIndex: number;
  poolSize: number;
  /** For a seeded spin: the phrase as used, the start of its hash, and the roll (1-based) it gave. */
  seed?: { phrase: string; digest: string; roll: number };
}

const REEL_LENGTH = 36;
/** Cards after the pick, so the reel looks like it stopped mid-strip. */
const REEL_TAIL = 4;

/** Seed phrases are compared without case or extra spaces: "Banana " and "banana" are one seed. */
export function normalizeSeed(phrase: string): string {
  return phrase.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase().slice(0, 100);
}

/**
 * Uniform draws in [0, n) from SHA-256(phrase, counter): the first draw picks the game.
 * Rejection sampling keeps every game equally likely for a random phrase.
 */
export function seededDraws(phrase: string): { digest: string; next: (n: number) => number } {
  let counter = 0;
  const block = () => createHash("sha256").update(`backlog-roulette\0${phrase}\0${counter++}`).digest();
  const digest = createHash("sha256").update(`backlog-roulette\0${phrase}\0${0}`).digest("hex").slice(0, 8);
  const RANGE = 2 ** 48;
  return {
    digest,
    next(n: number) {
      const limit = RANGE - (RANGE % n);
      for (;;) {
        const v = block().readUIntBE(0, 6);
        if (v < limit) return v % n;
      }
    },
  };
}

function spinGame(db: Db, appid: number, name: string): SpinGame {
  const row = db.prepare("SELECT items_json FROM apps WHERE appid = ?").get(appid) as { items_json: string | null } | undefined;
  return { appid, name, img: imageVersions(appid, row?.items_json ?? null) };
}

/**
 * Picks one game, at random (crypto-grade) or by the seed phrase, and records it in the
 * history. Null when the pool is empty.
 */
export function spin(db: Db, steamId: string, filters: SpinFilters = {}, now = nowSeconds()): SpinResult | null {
  const { games } = buildPool(db, steamId, filters, now);
  if (!games.length) return null;
  const phrase = filters.seed ? normalizeSeed(filters.seed) : "";
  const seeded = phrase ? seededDraws(phrase) : null;
  const draw = seeded ? seeded.next : randomInt;
  const pickAt = draw(games.length);
  const pick = games[pickAt];

  // The reel shows other games from the same pool (repeats allowed when it's small), with
  // the pick near the end.
  const others = games.filter((g) => g.appid !== pick.appid);
  const game = spinGame(db, pick.appid, pick.name);
  const pickIndex = REEL_LENGTH - REEL_TAIL - 1;
  const reel: SpinGame[] = [];
  for (let i = 0; i < REEL_LENGTH; i++) {
    if (i === pickIndex) {
      reel.push(game);
      continue;
    }
    const g = others.length ? others[draw(others.length)] : pick;
    reel.push(spinGame(db, g.appid, g.name));
  }

  const playtime = db.prepare("SELECT playtime_minutes FROM owned_games WHERE steamid = ? AND appid = ?").get(steamId, pick.appid) as {
    playtime_minutes: number;
  };
  const cleanFilters = {
    ...(filters.tags?.length ? { tags: filters.tags, tagMode: filters.tagMode ?? "any" } : {}),
    ...(filters.collection ? { collection: filters.collection } : {}),
    ...(filters.includeHidden ? { includeHidden: true } : {}),
    ...(filters.excludeVr ? { excludeVr: true } : {}),
    ...(phrase ? { seed: phrase } : {}),
  };
  const res = db
    .prepare("INSERT INTO picks (steamid, appid, picked_at, playtime_at_pick, filters_json) VALUES (?, ?, ?, ?, ?)")
    .run(steamId, pick.appid, now, playtime.playtime_minutes, Object.keys(cleanFilters).length ? JSON.stringify(cleanFilters) : null);
  return {
    pickId: Number(res.lastInsertRowid),
    game,
    reel,
    pickIndex,
    poolSize: games.length,
    ...(seeded ? { seed: { phrase, digest: seeded.digest, roll: pickAt + 1 } } : {}),
  };
}

// --- Outcomes ---

export const OUTCOMES = ["play", "reroll", "not_tonight", "never"] as const;
export type Outcome = (typeof OUTCOMES)[number];

/**
 * Records what was done with a pick. "Not tonight" keeps the game out of the pool for
 * notTonightDays; "Never" keeps it out until undone. Changing a pick's outcome later
 * replaces the mark it set.
 */
export function setOutcome(db: Db, steamId: string, pickId: number, outcome: Outcome, now = nowSeconds()): boolean {
  const pick = db.prepare("SELECT appid, outcome FROM picks WHERE id = ? AND steamid = ?").get(pickId, steamId) as
    | { appid: number; outcome: string | null }
    | undefined;
  if (!pick) return false;
  db.exec("BEGIN");
  try {
    db.prepare("UPDATE picks SET outcome = ?, outcome_at = ? WHERE id = ?").run(outcome, now, pickId);
    if (pick.outcome === "not_tonight" || pick.outcome === "never") {
      db.prepare("DELETE FROM exclusions WHERE steamid = ? AND appid = ? AND kind = ?").run(steamId, pick.appid, pick.outcome);
    }
    if (outcome === "not_tonight" || outcome === "never") {
      const until = outcome === "never" ? null : now + getSettings(db, steamId).notTonightDays * DAY;
      db.prepare(
        `INSERT INTO exclusions (steamid, appid, kind, until) VALUES (?, ?, ?, ?)
         ON CONFLICT (steamid, appid) DO UPDATE SET kind = excluded.kind, until = excluded.until
         WHERE exclusions.kind <> 'never' OR excluded.kind = 'never'`,
      ).run(steamId, pick.appid, outcome, until);
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  return true;
}

// --- History and marks ---

export interface HistoryEntry {
  id: number;
  appid: number;
  name: string;
  pickedAt: number;
  outcome: Outcome | null;
  outcomeAt: number | null;
  playtimeAtPick: number | null;
  playtimeNow: number | null;
  filters: SpinFilters | null;
  img: { capsule: string | null; header: string | null };
}

export function history(db: Db, steamId: string, limit = 100, before?: number): HistoryEntry[] {
  const rows = db
    .prepare(
      `SELECT p.id, p.appid, a.name, p.picked_at, p.outcome, p.outcome_at, p.playtime_at_pick, p.filters_json,
              o.playtime_minutes AS playtime_now, a.items_json
       FROM picks p JOIN apps a ON a.appid = p.appid
       LEFT JOIN owned_games o ON o.steamid = p.steamid AND o.appid = p.appid
       WHERE p.steamid = ? AND (? IS NULL OR p.id < ?)
       ORDER BY p.id DESC LIMIT ?`,
    )
    .all(steamId, before ?? null, before ?? null, Math.min(Math.max(limit, 1), 500)) as {
    id: number;
    appid: number;
    name: string;
    picked_at: number;
    outcome: Outcome | null;
    outcome_at: number | null;
    playtime_at_pick: number | null;
    filters_json: string | null;
    playtime_now: number | null;
    items_json: string | null;
  }[];
  return rows.map((r) => {
    const v = imageVersions(r.appid, r.items_json);
    return {
      id: r.id,
      appid: r.appid,
      name: r.name,
      pickedAt: r.picked_at,
      outcome: r.outcome,
      outcomeAt: r.outcome_at,
      playtimeAtPick: r.playtime_at_pick,
      playtimeNow: r.playtime_now,
      filters: r.filters_json ? (JSON.parse(r.filters_json) as SpinFilters) : null,
      img: { capsule: v.capsule, header: v.header },
    };
  });
}

/**
 * Deletes the whole spin history. Never and Not tonight marks are kept (they live in
 * exclusions), so clearing the history doesn't bring back games that were ruled out.
 */
export function clearHistory(db: Db, steamId: string): number {
  return Number(db.prepare("DELETE FROM picks WHERE steamid = ?").run(steamId).changes);
}

export interface Mark {
  appid: number;
  name: string;
  kind: "never" | "not_tonight";
  until: number | null;
}

/** Games kept out of the pool by Never, and by Not tonight while it lasts. */
export function activeMarks(db: Db, steamId: string, now = nowSeconds()): Mark[] {
  return db
    .prepare(
      `SELECT e.appid, a.name, e.kind, e.until FROM exclusions e JOIN apps a ON a.appid = e.appid
       WHERE e.steamid = ? AND (e.until IS NULL OR e.until > ?) ORDER BY e.kind, a.name COLLATE NOCASE`,
    )
    .all(steamId, now) as unknown as Mark[];
}

export function clearMark(db: Db, steamId: string, appid: number): boolean {
  return Number(db.prepare("DELETE FROM exclusions WHERE steamid = ? AND appid = ?").run(steamId, appid).changes) > 0;
}
