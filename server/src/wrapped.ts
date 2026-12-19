import type { Db } from "./db.js";
import { achievementIconCandidates, imageVersion, imageVersions } from "./images.js";
import { genreOf } from "./randomizer.js";
import { statsReport } from "./report.js";
import { TIER_SCORE } from "./taste.js";
import type { Tier } from "./tiers.js";

/**
 * Wrapped (docs/DESIGN.md, "Wrapped"): a recap of a month or a year. Steam keeps no
 * history, so each part says where it comes from:
 *   - hours per game, days played and streaks come from play_log, which starts when the
 *     daily snapshot did (`hours.since`);
 *   - "played" for a year is every game whose last play falls in it (plus anything in
 *     play_log), ranked by lifetime hours, since hours within the year aren't known;
 *   - achievements use the unlock times Steam reports, for the games whose achievements
 *     have been fetched (`achievements.coverage`);
 *   - tiers count games that moved to their tier in the period.
 * Periods use the server's local time.
 */

export type Period = { kind: "year"; year: number } | { kind: "month"; year: number; month: number };

export interface GameRef {
  appid: number;
  name: string;
  img: string | null;
  /** Lifetime minutes. */
  playtime: number;
}

export interface Wrapped {
  period: { kind: Period["kind"]; key: string; label: string; start: number; end: number; partial: boolean };
  /** Games played in the period, most lifetime hours first. */
  played: { count: number; games: GameRef[] };
  /** From play_log; null when nothing was logged in the period. */
  hours: {
    minutes: number;
    days: number;
    longestStreak: number;
    /** First logged day in the period, when logging started after the period did. */
    since: string | null;
    top: (GameRef & { minutes: number })[];
    busiestDay: { day: string; minutes: number } | null;
  } | null;
  achievements: {
    unlocked: number;
    games: number;
    rarest: { appid: number; game: string; name: string; description: string; percent: number; index: number; iconV: string | null }[];
    perfect: GameRef[];
    /** Played games in the period with achievements fetched, out of all played. */
    coverage: { have: number; of: number };
  };
  tiers: { placed: number; counts: Record<Tier, number>; top: GameRef[]; favoriteGenre: { genre: string; ranked: number; average: number } | null };
  spins: { picks: number; play: number; followed: number; brackets: number; rerolls: number; never: number };
  backlog: { from: number; to: number; fromDay: string; toDay: string } | null;
  /** Lifetime: the genre with the most hours, and the one most over-represented in the unplayed pile. */
  persona: { plays: string | null; hoards: string | null };
  /** The oldest game (by release) played in the period. */
  oldest: (GameRef & { year: number }) | null;
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const FOLLOW_MINUTES = 30;
const pad = (n: number) => String(n).padStart(2, "0");

export function parsePeriod(raw: string | undefined, now = new Date()): Period | null {
  if (!raw) return { kind: "year", year: now.getFullYear() };
  let m = /^(\d{4})$/.exec(raw);
  if (m) return validYear(Number(m[1]), now) ? { kind: "year", year: Number(m[1]) } : null;
  m = /^(\d{4})-(\d{2})$/.exec(raw);
  if (m) {
    const year = Number(m[1]);
    const month = Number(m[2]);
    if (!validYear(year, now) || month < 1 || month > 12) return null;
    if (year === now.getFullYear() && month > now.getMonth() + 1) return null;
    return { kind: "month", year, month };
  }
  return null;
}

const validYear = (y: number, now: Date) => y >= 2003 && y <= now.getFullYear();

function bounds(p: Period): { start: number; end: number; key: string; label: string; dayPrefix: string } {
  if (p.kind === "year") {
    return {
      start: new Date(p.year, 0, 1).getTime() / 1000,
      end: new Date(p.year + 1, 0, 1).getTime() / 1000,
      key: String(p.year),
      label: String(p.year),
      dayPrefix: `${p.year}-`,
    };
  }
  return {
    start: new Date(p.year, p.month - 1, 1).getTime() / 1000,
    end: new Date(p.year, p.month, 1).getTime() / 1000,
    key: `${p.year}-${pad(p.month)}`,
    label: `${MONTHS[p.month - 1]} ${p.year}`,
    dayPrefix: `${p.year}-${pad(p.month)}-`,
  };
}

/** Periods worth offering: every month and year from the first recorded activity to now. */
export function wrappedPeriods(db: Db, steamId: string, now = new Date()): { years: string[]; months: string[] } {
  const first = db
    .prepare(
      `SELECT MIN(t) AS t FROM (
         SELECT MIN(picked_at) AS t FROM picks WHERE steamid = ?1
         UNION ALL SELECT MIN(placed_at) FROM tiers WHERE steamid = ?1
         UNION ALL SELECT CAST(strftime('%s', MIN(day)) AS INTEGER) FROM play_log WHERE steamid = ?1
         UNION ALL SELECT CAST(strftime('%s', MIN(day)) AS INTEGER) FROM daily_stats WHERE steamid = ?1)`,
    )
    .get(steamId) as { t: number | null };
  const start = first.t ? new Date(first.t * 1000) : now;
  const months: string[] = [];
  for (let d = new Date(start.getFullYear(), start.getMonth(), 1); d <= now; d.setMonth(d.getMonth() + 1)) {
    months.push(`${d.getFullYear()}-${pad(d.getMonth() + 1)}`);
  }
  const years = [...new Set([now.getFullYear() - 1, ...months.map((m) => Number(m.slice(0, 4))), now.getFullYear()])]
    .filter((y) => y >= now.getFullYear() - 1)
    .sort((a, b) => b - a)
    .map(String);
  return { years, months: months.reverse() };
}

export function wrapped(db: Db, steamId: string, period: Period, now = Math.floor(Date.now() / 1000)): Wrapped {
  const b = bounds(period);
  const { start, end } = b;
  const tagNames = new Map((db.prepare("SELECT tagid, name FROM tags").all() as { tagid: number; name: string }[]).map((t) => [t.tagid, t.name]));
  const games = new Map(
    (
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
    ).map((r) => [r.appid, r]),
  );
  const ref = (appid: number): GameRef => {
    const g = games.get(appid);
    return { appid, name: g?.name ?? `App ${appid}`, img: g ? imageVersions(appid, g.items_json).capsule : null, playtime: g?.playtime ?? 0 };
  };
  const isGame = (appid: number) => {
    const t = games.get(appid)?.type;
    return t === null || t === undefined || t === "game" || t === "mod";
  };

  // Hours, from play_log.
  const logRows = db
    .prepare("SELECT day, appid, minutes FROM play_log WHERE steamid = ? AND day LIKE ? ORDER BY day")
    .all(steamId, `${b.dayPrefix}%`) as { day: string; appid: number; minutes: number }[];
  let hours: Wrapped["hours"] = null;
  if (logRows.length) {
    const perGame = new Map<number, number>();
    const perDay = new Map<string, number>();
    for (const r of logRows) {
      perGame.set(r.appid, (perGame.get(r.appid) ?? 0) + r.minutes);
      perDay.set(r.day, (perDay.get(r.day) ?? 0) + r.minutes);
    }
    const days = [...perDay.keys()].sort();
    let longest = 0;
    let run = 0;
    let prev: string | null = null;
    for (const d of days) {
      run = prev && nextDay(prev) === d ? run + 1 : 1;
      longest = Math.max(longest, run);
      prev = d;
    }
    const firstLogged = (db.prepare("SELECT MIN(day) AS d FROM play_log WHERE steamid = ?").get(steamId) as { d: string | null }).d;
    const busiest = [...perDay].sort((x, y) => y[1] - x[1])[0];
    hours = {
      minutes: [...perGame.values()].reduce((s, m) => s + m, 0),
      days: days.length,
      longestStreak: longest,
      since: firstLogged && firstLogged > `${b.dayPrefix}01` ? firstLogged : null,
      top: [...perGame]
        .sort((x, y) => y[1] - x[1])
        .slice(0, 5)
        .map(([appid, minutes]) => ({ ...ref(appid), minutes })),
      busiestDay: busiest ? { day: busiest[0], minutes: busiest[1] } : null,
    };
  }

  // Played: last play in the period, plus anything logged in it.
  const playedIds = new Set<number>(logRows.map((r) => r.appid));
  for (const g of games.values()) if (g.last_played && g.last_played >= start && g.last_played < end && g.playtime > 0) playedIds.add(g.appid);
  const played = [...playedIds].filter(isGame).map(ref).sort((x, y) => y.playtime - x.playtime);

  // Oldest game played.
  let oldest: Wrapped["oldest"] = null;
  for (const id of playedIds) {
    const g = games.get(id);
    if (!g?.released || !isGame(id)) continue;
    if (!oldest || g.released < (games.get(oldest.appid)!.released ?? Infinity)) {
      oldest = { ...ref(id), year: new Date(g.released * 1000).getUTCFullYear() };
    }
  }

  // Achievements: unlock times inside the period, across every game fetched.
  const achRows = db.prepare("SELECT appid, data_json FROM achievements WHERE steamid = ?").all(steamId) as { appid: number; data_json: string }[];
  let unlocked = 0;
  const unlockGames = new Set<number>();
  const rare: Wrapped["achievements"]["rarest"] = [];
  const perfect: GameRef[] = [];
  const fetched = new Set<number>();
  for (const row of achRows) {
    fetched.add(row.appid);
    const data = JSON.parse(row.data_json) as {
      has: boolean;
      items: { name: string; description: string; hidden: boolean; icon: string | null; achieved: boolean; unlockTime: number | null; percent: number | null }[];
    };
    if (!data.has) continue;
    let last = 0;
    data.items.forEach((a, index) => {
      if (!a.achieved || !a.unlockTime) return;
      last = Math.max(last, a.unlockTime);
      if (a.unlockTime < start || a.unlockTime >= end) return;
      unlocked++;
      unlockGames.add(row.appid);
      if (a.percent !== null) {
        rare.push({
          appid: row.appid,
          game: games.get(row.appid)?.name ?? `App ${row.appid}`,
          name: a.name,
          description: a.description,
          percent: a.percent,
          index,
          iconV: imageVersion(achievementIconCandidates(a.icon)),
        });
      }
    });
    if (data.items.length && data.items.every((a) => a.achieved) && last >= start && last < end) perfect.push(ref(row.appid));
  }
  rare.sort((x, y) => x.percent - y.percent);

  // Tiers that changed in the period; the favourite genre is over every ranked game.
  const tierRows = db.prepare("SELECT appid, tier, placed_at FROM tiers WHERE steamid = ?").all(steamId) as { appid: number; tier: Tier; placed_at: number }[];
  const counts: Record<Tier, number> = { s: 0, a: 0, b: 0, c: 0, d: 0, f: 0, never: 0 };
  const placedS: { appid: number; at: number }[] = [];
  for (const t of tierRows) {
    if (t.placed_at < start || t.placed_at >= end) continue;
    counts[t.tier]++;
    if (t.tier === "s") placedS.push({ appid: t.appid, at: t.placed_at });
  }
  const genreScores = new Map<string, { sum: number; n: number }>();
  for (const t of tierRows) {
    const g = games.get(t.appid);
    if (!g) continue;
    const genre = genreOf(g.tag_ids_json ? (JSON.parse(g.tag_ids_json) as number[]) : [], tagNames);
    if (genre === "Untagged" || genre === "Other") continue;
    const e = genreScores.get(genre) ?? { sum: 0, n: 0 };
    e.sum += TIER_SCORE[t.tier];
    e.n++;
    genreScores.set(genre, e);
  }
  const fav = [...genreScores]
    .filter(([, e]) => e.n >= 3)
    .map(([genre, e]) => ({ genre, ranked: e.n, average: Math.round((e.sum / e.n) * 100) / 100 }))
    .sort((x, y) => y.average - x.average || y.ranked - x.ranked)[0];

  // Spins.
  const picks = db
    .prepare(
      `SELECT p.outcome, p.filters_json, p.playtime_at_pick, o.playtime_minutes AS playtime_now
       FROM picks p LEFT JOIN owned_games o ON o.steamid = p.steamid AND o.appid = p.appid
       WHERE p.steamid = ? AND p.picked_at >= ? AND p.picked_at < ?`,
    )
    .all(steamId, start, end) as { outcome: string | null; filters_json: string | null; playtime_at_pick: number | null; playtime_now: number | null }[];
  const spins = { picks: picks.length, play: 0, followed: 0, brackets: 0, rerolls: 0, never: 0 };
  for (const p of picks) {
    if (p.outcome === "play") {
      spins.play++;
      if ((p.playtime_now ?? 0) - (p.playtime_at_pick ?? 0) >= FOLLOW_MINUTES) spins.followed++;
    }
    if (p.outcome === "reroll") spins.rerolls++;
    if (p.outcome === "never") spins.never++;
    if (p.filters_json && (JSON.parse(p.filters_json) as { bracket?: number }).bracket) spins.brackets++;
  }

  // Backlog: the first and last snapshot in the period.
  const snaps = db
    .prepare("SELECT day, backlog FROM daily_stats WHERE steamid = ? AND day LIKE ? ORDER BY day")
    .all(steamId, `${b.dayPrefix}%`) as { day: string; backlog: number }[];
  const backlog =
    snaps.length >= 2 ? { from: snaps[0].backlog, to: snaps[snaps.length - 1].backlog, fromDay: snaps[0].day, toDay: snaps[snaps.length - 1].day } : null;

  // Persona, from the lifetime buy-vs-play shares.
  const bvp = statsReport(db, steamId, now).buyVsPlay;
  const plays = [...bvp].sort((x, y) => y.minutesShare - x.minutesShare)[0];
  const hoards = [...bvp].filter((r) => r.unplayedShare > r.minutesShare).sort((x, y) => y.unplayedShare - y.minutesShare - (x.unplayedShare - x.minutesShare))[0];

  return {
    period: { kind: period.kind, key: b.key, label: b.label, start, end, partial: end > now },
    played: { count: played.length, games: played.slice(0, 5) },
    hours,
    achievements: {
      unlocked,
      games: unlockGames.size,
      rarest: rare.slice(0, 3),
      perfect,
      coverage: { have: played.filter((g) => fetched.has(g.appid)).length, of: played.length },
    },
    tiers: {
      placed: Object.values(counts).reduce((s, n) => s + n, 0),
      counts,
      top: placedS
        .sort((x, y) => (games.get(y.appid)?.playtime ?? 0) - (games.get(x.appid)?.playtime ?? 0))
        .slice(0, 6)
        .map((t) => ref(t.appid)),
      favoriteGenre: fav ?? null,
    },
    spins,
    backlog,
    persona: { plays: plays?.genre ?? null, hoards: hoards && hoards.genre !== plays?.genre ? hoards.genre : null },
    oldest,
  };
}

function nextDay(day: string): string {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}
