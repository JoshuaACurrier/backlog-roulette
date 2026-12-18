import type { Db } from "./db.js";
import { buildPool, getSettings } from "./randomizer.js";

/**
 * The daily snapshot (docs/DESIGN.md, "Daily snapshot"). Steam only reports totals, so
 * history has to be recorded as it happens: one row of library totals a day, and the
 * minutes each game gained between owned-games syncs (play_log, written by the sync).
 */

/** Hours after midnight that still count as the day before: a 1 am session is last night's. */
const DAY_ROLLOVER_HOURS = 5;

/** The local (TZ) date an activity at `unixSeconds` counts toward, as YYYY-MM-DD. */
export function activityDay(unixSeconds: number): string {
  const d = new Date((unixSeconds - DAY_ROLLOVER_HOURS * 3600) * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export interface Snapshot {
  day: string;
  owned: number;
  /** Games (not DLC or tools) at or under the randomizer's playtime threshold. */
  unplayed: number;
  /** Games the randomizer would offer with no filters. */
  backlog: number;
  totalMinutes: number;
}

/** Records today's totals, replacing an earlier snapshot from the same day. */
export function recordSnapshot(db: Db, steamId: string, now = Math.floor(Date.now() / 1000)): Snapshot {
  const threshold = getSettings(db, steamId).playtimeThresholdMinutes;
  const totals = db
    .prepare(
      `SELECT COUNT(*) AS owned, COALESCE(SUM(o.playtime_minutes), 0) AS minutes,
              COALESCE(SUM(o.playtime_minutes <= ? AND (a.type IS NULL OR a.type IN ('game', 'mod'))), 0) AS unplayed
       FROM owned_games o JOIN apps a ON a.appid = o.appid WHERE o.steamid = ?`,
    )
    .get(threshold, steamId) as { owned: number; minutes: number; unplayed: number };
  const snap: Snapshot = {
    day: activityDay(now),
    owned: totals.owned,
    unplayed: totals.unplayed,
    backlog: buildPool(db, steamId, {}, now).games.length,
    totalMinutes: totals.minutes,
  };
  db.prepare(
    `INSERT INTO daily_stats (steamid, day, owned, unplayed, backlog, total_minutes, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (steamid, day) DO UPDATE SET owned = excluded.owned, unplayed = excluded.unplayed, backlog = excluded.backlog,
       total_minutes = excluded.total_minutes, recorded_at = excluded.recorded_at`,
  ).run(steamId, snap.day, snap.owned, snap.unplayed, snap.backlog, snap.totalMinutes, now);
  return snap;
}

export function snapshotSummary(db: Db, steamId: string): { days: number; since: string | null; playLogDays: number } {
  const s = db.prepare("SELECT COUNT(*) AS days, MIN(day) AS since FROM daily_stats WHERE steamid = ?").get(steamId) as {
    days: number;
    since: string | null;
  };
  const p = db.prepare("SELECT COUNT(DISTINCT day) AS n FROM play_log WHERE steamid = ?").get(steamId) as { n: number };
  return { days: s.days, since: s.since, playLogDays: p.n };
}
