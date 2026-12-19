import type { Db } from "./db.js";
import { imageVersions } from "./images.js";
import { PLAYABLE_TYPES } from "./steam/api.js";
import { buildPool, genreOf, getSettings, type Outcome } from "./randomizer.js";
import { snapshotSummary } from "./stats.js";
import type { Tier } from "./tiers.js";

/**
 * The Stats page (docs/DESIGN.md, "Stats"): one report built from the library, the
 * tier list, the spin history and the daily snapshot. Each game counts under one genre
 * (genreOf, as on the slot machine), so genre shares add up to 100%.
 */

const TOP_GENRES = 10;
const TIER_GENRES = 8;
const MIN_TIER_GENRE = 3;
/** A Play pick counts as followed through after this many more minutes in the game. */
const FOLLOW_MINUTES = 30;
const SHOT_LIST = 24;

export interface StatsReport {
  totals: { owned: number; playable: number; unplayed: number; minutes: number; backlog: number; ranked: number };
  buyVsPlay: { genre: string; unplayed: number; unplayedShare: number; minutes: number; minutesShare: number }[];
  eras: { year: number; played: number; unplayed: number }[];
  undated: { played: number; unplayed: number };
  oldestUnplayed: { appid: number; name: string; year: number; img: string | null } | null;
  anotherShot: { count: number; games: { appid: number; name: string; playtime: number; lastPlayed: number | null; img: string | null }[] };
  backlogTrend: { day: string; backlog: number; unplayed: number }[];
  minutesByMonth: { month: string; minutes: number }[];
  followThrough: { outcomes: Record<Outcome | "none", number>; picks: number; playPicks: number; playedSince: number; minutes: number };
  tierByGenre: { genre: string; counts: Record<Exclude<Tier, "never">, number>; total: number }[];
  snapshots: { days: number; since: string | null; playLogDays: number };
}

export function statsReport(db: Db, steamId: string, now = Math.floor(Date.now() / 1000)): StatsReport {
  const threshold = getSettings(db, steamId).playtimeThresholdMinutes;
  const tagNames = new Map((db.prepare("SELECT tagid, name FROM tags").all() as { tagid: number; name: string }[]).map((t) => [t.tagid, t.name]));
  const rows = (
    db
      .prepare(
        `SELECT o.appid, a.name, a.type, o.playtime_minutes AS playtime, o.last_played, a.tag_ids_json, a.items_json,
                COALESCE(NULLIF(json_extract(a.items_json, '$.release.original_release_date'), 0),
                         json_extract(a.items_json, '$.release.steam_release_date')) AS released
         FROM owned_games o JOIN apps a ON a.appid = o.appid WHERE o.steamid = ?`,
      )
      .all(steamId) as {
      appid: number;
      name: string;
      type: string | null;
      playtime: number;
      last_played: number | null;
      tag_ids_json: string | null;
      items_json: string | null;
      released: number | null;
    }[]
  ).map((r) => ({ ...r, genre: genreOf(r.tag_ids_json ? (JSON.parse(r.tag_ids_json) as number[]) : [], tagNames) }));
  const playable = rows.filter((r) => r.type === null || PLAYABLE_TYPES.includes(r.type));
  const unplayed = playable.filter((r) => r.playtime <= threshold);
  const minutes = rows.reduce((s, r) => s + r.playtime, 0);

  // What you buy vs. what you play.
  const byGenre = new Map<string, { unplayed: number; minutes: number }>();
  for (const r of playable) {
    const e = byGenre.get(r.genre) ?? { unplayed: 0, minutes: 0 };
    if (r.playtime <= threshold) e.unplayed++;
    e.minutes += r.playtime;
    byGenre.set(r.genre, e);
  }
  const playMinutes = playable.reduce((s, r) => s + r.playtime, 0);
  const buyVsPlay = [...byGenre]
    .filter(([g]) => g !== "Untagged" && g !== "Other")
    .map(([genre, e]) => ({
      genre,
      unplayed: e.unplayed,
      unplayedShare: unplayed.length ? e.unplayed / unplayed.length : 0,
      minutes: e.minutes,
      minutesShare: playMinutes ? e.minutes / playMinutes : 0,
    }))
    .sort((a, b) => Math.max(b.unplayedShare, b.minutesShare) - Math.max(a.unplayedShare, a.minutesShare))
    .slice(0, TOP_GENRES);

  // Library by era.
  const years = new Map<number, { played: number; unplayed: number }>();
  const undated = { played: 0, unplayed: 0 };
  let oldest: (typeof playable)[number] | null = null;
  for (const r of playable) {
    const isUnplayed = r.playtime <= threshold;
    if (!r.released) {
      undated[isUnplayed ? "unplayed" : "played"]++;
      continue;
    }
    const y = new Date(r.released * 1000).getUTCFullYear();
    const e = years.get(y) ?? { played: 0, unplayed: 0 };
    e[isUnplayed ? "unplayed" : "played"]++;
    years.set(y, e);
    if (isUnplayed && (!oldest || r.released < oldest.released!)) oldest = r;
  }
  const eras: StatsReport["eras"] = [];
  if (years.size) {
    const ys = [...years.keys()];
    for (let y = Math.min(...ys); y <= Math.max(...ys); y++) eras.push({ year: y, ...(years.get(y) ?? { played: 0, unplayed: 0 }) });
  }

  // Give it another shot: the same pool rules as the spin option.
  const shotPool = buildPool(db, steamId, { shot: true }, now).games;
  const byId = new Map(rows.map((r) => [r.appid, r]));
  const shotGames = shotPool
    .map((g) => byId.get(g.appid)!)
    .sort((a, b) => (a.last_played ?? 0) - (b.last_played ?? 0))
    .slice(0, SHOT_LIST)
    .map((r) => ({ appid: r.appid, name: r.name, playtime: r.playtime, lastPlayed: r.last_played, img: imageVersions(r.appid, r.items_json).capsule }));

  // The snapshot.
  const backlogTrend = db
    .prepare("SELECT day, backlog, unplayed FROM daily_stats WHERE steamid = ? ORDER BY day")
    .all(steamId) as StatsReport["backlogTrend"];
  const minutesByMonth = db
    .prepare("SELECT substr(day, 1, 7) AS month, SUM(minutes) AS minutes FROM play_log WHERE steamid = ? GROUP BY month ORDER BY month")
    .all(steamId) as StatsReport["minutesByMonth"];

  // Spin follow-through.
  const picks = db
    .prepare(
      `SELECT p.outcome, p.playtime_at_pick, o.playtime_minutes AS playtime_now
       FROM picks p LEFT JOIN owned_games o ON o.steamid = p.steamid AND o.appid = p.appid WHERE p.steamid = ?`,
    )
    .all(steamId) as { outcome: Outcome | null; playtime_at_pick: number | null; playtime_now: number | null }[];
  const outcomes: Record<Outcome | "none", number> = { play: 0, reroll: 0, not_tonight: 0, never: 0, none: 0 };
  let playedSince = 0;
  let sinceMinutes = 0;
  for (const p of picks) {
    outcomes[p.outcome ?? "none"]++;
    if (p.outcome === "play") {
      const gained = (p.playtime_now ?? 0) - (p.playtime_at_pick ?? 0);
      if (gained >= FOLLOW_MINUTES) playedSince++;
      sinceMinutes += Math.max(0, gained);
    }
  }

  // Tier mix by genre.
  const tiers = db.prepare("SELECT appid, tier FROM tiers WHERE steamid = ? AND tier <> 'never'").all(steamId) as { appid: number; tier: Tier }[];
  const tierGenres = new Map<string, StatsReport["tierByGenre"][number]>();
  for (const t of tiers) {
    const r = byId.get(t.appid);
    if (!r || r.genre === "Untagged" || r.genre === "Other") continue;
    const e = tierGenres.get(r.genre) ?? { genre: r.genre, counts: { s: 0, a: 0, b: 0, c: 0, d: 0, f: 0 }, total: 0 };
    e.counts[t.tier as Exclude<Tier, "never">]++;
    e.total++;
    tierGenres.set(r.genre, e);
  }

  const ranked = (db.prepare("SELECT COUNT(*) AS n FROM tiers WHERE steamid = ?").get(steamId) as { n: number }).n;
  return {
    totals: {
      owned: rows.length,
      playable: playable.length,
      unplayed: unplayed.length,
      minutes,
      backlog: buildPool(db, steamId, {}, now).games.length,
      ranked,
    },
    buyVsPlay,
    eras,
    undated,
    oldestUnplayed: oldest
      ? { appid: oldest.appid, name: oldest.name, year: new Date(oldest.released! * 1000).getUTCFullYear(), img: imageVersions(oldest.appid, oldest.items_json).capsule }
      : null,
    anotherShot: { count: shotPool.length, games: shotGames },
    backlogTrend,
    minutesByMonth,
    followThrough: { outcomes, picks: picks.length, playPicks: outcomes.play, playedSince, minutes: sinceMinutes },
    tierByGenre: [...tierGenres.values()]
      .filter((e) => e.total >= MIN_TIER_GENRE)
      .sort((a, b) => b.total - a.total)
      .slice(0, TIER_GENRES),
    snapshots: snapshotSummary(db, steamId),
  };
}


