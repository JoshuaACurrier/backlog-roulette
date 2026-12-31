import type { Db } from "./db.js";
import { STORE_STALE_AFTER, sleep } from "./sync/store.js";

/**
 * IGDB (api-docs.igdb.com): time to beat and co-op details for Steam games. IGDB belongs to
 * Twitch, so its API takes a Twitch application token. Its FAQ asks clients to store the
 * data and serve it themselves, which is what the igdb table is for.
 *
 * Error messages never include the credentials or the token.
 */

const TOKEN_URL = "https://id.twitch.tv/oauth2/token";
const API = "https://api.igdb.com/v4";
const REQUEST_TIMEOUT_MS = 15_000;
/** IGDB allows 4 requests a second. */
const REQUEST_GAP_MS = 300;
/** The most rows IGDB returns for one request. */
export const IGDB_PAGE = 500;
/** Steam games asked about at a time. */
const BATCH = 200;
/** external_game_sources: Steam. uid is then the Steam app ID. */
const STEAM_SOURCE = 1;
/** IGDB platform IDs a Steam game can run on, best first: Windows, Mac, Linux. */
const PC_PLATFORMS = [6, 14, 3];

export class IgdbError extends Error {
  constructor(
    endpoint: string,
    public readonly status: number,
    detail = "",
  ) {
    super(`IGDB ${endpoint} failed with ${status ? `HTTP ${status}` : "no response"}${detail ? `: ${detail}` : ""}`);
  }
}

export interface MultiplayerMode {
  id: number;
  game: number;
  platform?: number;
  campaigncoop?: boolean;
  dropin?: boolean;
  lancoop?: boolean;
  offlinecoop?: boolean;
  offlinecoopmax?: number;
  onlinecoop?: boolean;
  onlinecoopmax?: number;
  splitscreen?: boolean;
}

export interface TimeToBeat {
  id: number;
  game_id: number;
  /** Seconds. */
  hastily?: number;
  normally?: number;
  completely?: number;
  /** How many people submitted a time. */
  count?: number;
}

export interface IgdbOptions {
  signal?: AbortSignal;
  /** Pause between requests. */
  delayMs?: number;
  /** Pause after "too many requests". */
  backoffMs?: number;
  now?: () => number;
}

/** A logged-in IGDB client: one request at a time, spaced to stay under the rate limit. */
export class IgdbClient {
  private token: string | null = null;
  private requested = false;

  constructor(
    private readonly clientId: string,
    private readonly clientSecret: string,
    private readonly opts: IgdbOptions = {},
  ) {}

  private async send(endpoint: string, url: string, init: RequestInit): Promise<Response> {
    const { signal } = this.opts;
    if (this.requested) await sleep(this.opts.delayMs ?? REQUEST_GAP_MS, signal);
    this.requested = true;
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    try {
      return await fetch(url, { ...init, method: "POST", signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    } catch (err) {
      if (signal?.aborted) throw signal.reason;
      throw new IgdbError(endpoint, 0, (err as Error).name === "TimeoutError" ? "timed out" : "network error");
    }
  }

  private async login(): Promise<string> {
    const res = await this.send("login", TOKEN_URL, {
      body: new URLSearchParams({ client_id: this.clientId, client_secret: this.clientSecret, grant_type: "client_credentials" }),
    });
    if (!res.ok) throw new IgdbError("login", res.status, res.status < 500 ? "check IGDB_CLIENT_ID and IGDB_CLIENT_SECRET" : "");
    const token = ((await res.json()) as { access_token?: string }).access_token;
    if (!token) throw new IgdbError("login", res.status, "no token in the answer");
    return token;
  }

  /** One request, logging in first, and once more if the token has been dropped. */
  private async post(endpoint: string, body: string): Promise<unknown[]> {
    let relogged = false;
    for (let limited = 0; ; ) {
      this.token ??= await this.login();
      const res = await this.send(endpoint, `${API}/${endpoint}`, {
        headers: { "client-id": this.clientId, authorization: `Bearer ${this.token}`, accept: "application/json" },
        body,
      });
      if (res.ok) return (await res.json()) as unknown[];
      if (res.status === 401 && !relogged) {
        relogged = true;
        this.token = null;
      } else if (res.status === 429 && limited < 5) {
        limited++;
        await sleep(this.opts.backoffMs ?? 5_000, this.opts.signal);
      } else {
        throw new IgdbError(endpoint, res.status, res.status === 429 ? "rate limited" : "");
      }
    }
  }

  /** Every row matching `where`, a page at a time. */
  async all<T>(endpoint: string, fields: string, where: string): Promise<T[]> {
    const rows: T[] = [];
    for (let offset = 0; ; offset += IGDB_PAGE) {
      const page = (await this.post(endpoint, `fields ${fields}; where ${where}; sort id asc; limit ${IGDB_PAGE}; offset ${offset};`)) as T[];
      rows.push(...page);
      if (page.length < IGDB_PAGE) return rows;
    }
  }
}

// --- Co-op ---

/** What IGDB knows about a game's co-op on PC. Counts are null when it doesn't say. */
export interface IgdbCoop {
  online: boolean;
  local: boolean;
  lan: boolean;
  onlineMax: number | null;
  localMax: number | null;
  campaign: boolean;
  dropIn: boolean;
  splitScreen: boolean;
}

/**
 * IGDB keeps one record per platform. Steam games are read from the PC ones (or records
 * with no platform); console-only records are ignored, since their player counts can differ.
 */
export function coopFromModes(modes: MultiplayerMode[]): IgdbCoop | null {
  const platform = PC_PLATFORMS.find((p) => modes.some((m) => m.platform === p));
  const mine = modes.filter((m) => m.platform === platform);
  if (!mine.length) return null;
  const some = (key: "onlinecoop" | "offlinecoop" | "lancoop" | "campaigncoop" | "dropin" | "splitscreen") => mine.some((m) => m[key] === true);
  // IGDB leaves counts at 0 when nobody filled them in, and co-op for one isn't co-op.
  const most = (key: "onlinecoopmax" | "offlinecoopmax") => {
    const n = Math.max(0, ...mine.map((m) => m[key] ?? 0));
    return n >= 2 ? n : null;
  };
  return {
    online: some("onlinecoop"),
    local: some("offlinecoop"),
    lan: some("lancoop"),
    onlineMax: most("onlinecoopmax"),
    localMax: most("offlinecoopmax"),
    campaign: some("campaigncoop"),
    dropIn: some("dropin"),
    splitScreen: some("splitscreen"),
  };
}

export const COOP_TYPES = ["online", "local", "lan"] as const;
export type CoopType = (typeof COOP_TYPES)[number];

/** Steam store categories: Co-op, then online, shared/split screen and LAN co-op. */
const STEAM_COOP = 9;
const STEAM_COOP_TYPE: Record<CoopType, number> = { online: 38, local: 39, lan: 48 };

export interface Coop {
  /** Empty when the game has co-op but nobody says which kind. */
  types: CoopType[];
  onlineMax: number | null;
  localMax: number | null;
  /** Only ever shown when true: IGDB's "no" is often just a blank. */
  campaign: boolean;
  dropIn: boolean;
  splitScreen: boolean;
}

/**
 * A game's co-op: Steam decides whether it has any and of which kinds, and IGDB adds the
 * player counts and details. IGDB also names the kinds when Steam only says "Co-op", and
 * stands in for Steam when the game has no store categories (delisted). Null: no co-op.
 */
export function mergeCoop(categoryIds: number[] | null, igdb: IgdbCoop | null): Coop | null {
  const steamTypes = COOP_TYPES.filter((t) => categoryIds?.includes(STEAM_COOP_TYPE[t]));
  const igdbTypes = COOP_TYPES.filter((t) => igdb?.[t]);
  const hasCoop = categoryIds?.length ? steamTypes.length > 0 || categoryIds.includes(STEAM_COOP) : igdbTypes.length > 0 || !!igdb?.campaign;
  if (!hasCoop) return null;
  const types = steamTypes.length ? steamTypes : igdbTypes;
  return {
    types,
    onlineMax: types.includes("online") ? (igdb?.onlineMax ?? null) : null,
    localMax: types.includes("local") ? (igdb?.localMax ?? null) : null,
    campaign: igdb?.campaign ?? false,
    dropIn: igdb?.dropIn ?? false,
    splitScreen: igdb?.splitScreen ?? false,
  };
}

/** Whether a game has this kind of co-op ("any": some kind), for at least `players` people. */
export function coopMatches(coop: Coop | null, type: CoopType | "any", players = 2): boolean {
  if (!coop || (type !== "any" && !coop.types.includes(type))) return false;
  if (players <= 2) return true;
  // IGDB has no count for LAN on its own, so LAN goes by whichever count there is.
  const counts = type === "online" ? [coop.onlineMax] : type === "local" ? [coop.localMax] : [coop.onlineMax, coop.localMax];
  return Math.max(0, ...counts.map((n) => n ?? 0)) >= players;
}

// --- Time to beat ---

/** Average times in seconds, from IGDB's users. */
export interface GameTime {
  rushed: number | null;
  normal: number | null;
  complete: number | null;
  submissions: number;
}

export interface IgdbRow {
  hastily: number | null;
  normally: number | null;
  completely: number | null;
  submissions: number | null;
  coop_json: string | null;
}

/**
 * Averages over 1,000 hours are typos, jokes or endless games (33,501 h for Garry's Mod,
 * 9,999 h for Bloons TD 6), so they count as no time.
 */
const MAX_BELIEVABLE = 1000 * 3600;
const believable = (seconds: number | null) => (seconds && seconds <= MAX_BELIEVABLE ? seconds : null);

export function gameTime(r: IgdbRow): GameTime | null {
  const [rushed, normal, complete] = [r.hastily, r.normally, r.completely].map(believable);
  if (!rushed && !normal && !complete) return null;
  return { rushed, normal, complete, submissions: r.submissions ?? 0 };
}

/**
 * The time that filters and sorting go by: a normal playthrough, else a rushed one. When the
 * normal time isn't believable, neither is a rushed one from the same few people.
 */
export function filterTime(r: Pick<IgdbRow, "hastily" | "normally">): number | null {
  return believable(r.normally || r.hastily);
}

export function parseCoop(json: string | null): IgdbCoop | null {
  return json ? (JSON.parse(json) as IgdbCoop) : null;
}

// --- Crawl ---

export interface IgdbCrawlResult {
  fetched: number;
  matched: number;
  times: number;
  coop: number;
}

/**
 * Looks up every owned game whose IGDB data is missing or a month old, 200 at a time.
 * Restart-safe: a batch is written in one transaction, and games IGDB doesn't have get a
 * row with no igdb_id, so they aren't asked about again until it goes stale.
 */
export async function crawlIgdb(db: Db, clientId: string, clientSecret: string, opts: IgdbOptions = {}): Promise<IgdbCrawlResult> {
  const now = opts.now ?? (() => Math.floor(Date.now() / 1000));
  const pending = (
    db
      .prepare(
        `SELECT DISTINCT a.appid FROM apps a JOIN owned_games o ON o.appid = a.appid LEFT JOIN igdb i ON i.appid = a.appid
         WHERE (a.type IN ('game', 'mod') OR a.type IS NULL) AND a.items_fetched_at IS NOT NULL
           AND (i.fetched_at IS NULL OR i.fetched_at < ?)
         ORDER BY a.appid`,
      )
      .all(now() - STORE_STALE_AFTER) as { appid: number }[]
  ).map((r) => r.appid);

  const result: IgdbCrawlResult = { fetched: 0, matched: 0, times: 0, coop: 0 };
  const client = new IgdbClient(clientId, clientSecret, opts);
  const save = db.prepare(
    `INSERT INTO igdb (appid, igdb_id, hastily, normally, completely, submissions, coop_json, fetched_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (appid) DO UPDATE SET igdb_id = excluded.igdb_id, hastily = excluded.hastily, normally = excluded.normally,
       completely = excluded.completely, submissions = excluded.submissions, coop_json = excluded.coop_json, fetched_at = excluded.fetched_at`,
  );

  for (let i = 0; i < pending.length; i += BATCH) {
    const batch = pending.slice(i, i + BATCH);
    const links = await client.all<{ id: number; game?: number; uid: string }>(
      "external_games",
      "game,uid",
      `external_game_source = ${STEAM_SOURCE} & uid = (${batch.map((id) => `"${id}"`).join(",")})`,
    );
    // A few apps are linked to several IGDB games (an edition or a bundle); the oldest entry is the game itself.
    const gameOf = new Map<number, number>();
    for (const l of links) {
      if (!l.game) continue;
      const appid = Number(l.uid);
      gameOf.set(appid, Math.min(l.game, gameOf.get(appid) ?? Infinity));
    }

    const times = new Map<number, TimeToBeat>();
    const modes = new Map<number, MultiplayerMode[]>();
    const ids = [...new Set(gameOf.values())].join(",");
    if (ids) {
      for (const t of await client.all<TimeToBeat>("game_time_to_beats", "game_id,hastily,normally,completely,count", `game_id = (${ids})`)) {
        times.set(t.game_id, t);
      }
      const fields = "game,platform,campaigncoop,dropin,lancoop,offlinecoop,offlinecoopmax,onlinecoop,onlinecoopmax,splitscreen";
      for (const m of await client.all<MultiplayerMode>("multiplayer_modes", fields, `game = (${ids})`)) {
        modes.set(m.game, [...(modes.get(m.game) ?? []), m]);
      }
    }
    opts.signal?.throwIfAborted();

    const t = now();
    db.exec("BEGIN");
    try {
      for (const appid of batch) {
        const game = gameOf.get(appid) ?? null;
        const time = game === null ? undefined : times.get(game);
        const coop = game === null ? null : coopFromModes(modes.get(game) ?? []);
        save.run(
          appid,
          game,
          time?.hastily ?? null,
          time?.normally ?? null,
          time?.completely ?? null,
          time?.count ?? null,
          coop && JSON.stringify(coop),
          t,
        );
        if (game !== null) result.matched++;
        if (time?.hastily || time?.normally) result.times++;
        if (coop && (coop.online || coop.local || coop.lan)) result.coop++;
      }
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
    result.fetched += batch.length;
  }
  return result;
}
