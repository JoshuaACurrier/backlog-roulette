import Fastify, { type FastifyInstance, type FastifyReply } from "fastify";
import fastifyStatic from "@fastify/static";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Config } from "./config.js";
import { replaceCollections, type Db } from "./db.js";
import { gameDetail, libraryListing, libraryProgress, listCollections } from "./library.js";
import { IMAGE_KINDS, ImageCache, ImageFetchError, imageVersions, maxImageIndex, type ImageKind } from "./images.js";
import { getAppDetails } from "./steam/api.js";
import { trimDetails } from "./sync/store.js";
import {
  activeMarks,
  buildPool,
  clearHistory,
  clearMark,
  getSettings,
  history,
  OUTCOMES,
  saveSettings,
  setOutcome,
  SettingsError,
  spin,
  bracket,
  BRACKET_SIZE,
  BracketError,
  bracketWinner,
  DECK_FILTERS,
  type DeckFilter,
  type Outcome,
  type SpinFilters,
} from "./randomizer.js";
import { snapshotSummary } from "./stats.js";
import { statsReport } from "./report.js";
import { parsePeriod, wrapped, wrappedPeriods } from "./wrapped.js";
import { MIN_RANKED, rankedCount, TasteError } from "./taste.js";
import { clearTier, isTier, listTiers, setTier, tierOf, TIERS } from "./tiers.js";
import { AchievementsError, AchievementStore } from "./achievements.js";
import { COOP_TYPES, type CoopType } from "./igdb.js";
import { jobStates } from "./sync/scheduler.js";
import { bearerMatches, makeAccessGuard } from "./auth.js";
import { parseCollections } from "./steam/collections.js";
import type { JWTVerifyGetKey } from "jose";

const here = path.dirname(fileURLToPath(import.meta.url));
const VERSION = "1.2.0";

/** Routes that skip Cloudflare Access: the health check, and the import (it has its own token). */
const ACCESS_EXEMPT = ["/api/health", "/api/collections/import"];

export interface AppOptions {
  logger?: boolean;
  /** Where log lines go when logging is on; defaults to stdout (tests capture it). */
  logStream?: NodeJS.WritableStream;
  /** Built frontend folder; defaults to dist/web next to the compiled server. */
  webRoot?: string;
  /** Replaces the Cloudflare Access key set (tests only). */
  accessKeys?: JWTVerifyGetKey;
  /** Background sync; without it, POST /api/sync answers 503. */
  sync?: SyncControl;
  /** Artwork cache; defaults to one under config.imageCacheDir. */
  images?: ImageCache;
  /** Shared with the scheduler's crawl; defaults to a new one when the Steam key is set. */
  achievements?: AchievementStore;
}

export interface SyncControl {
  readonly running: boolean;
  /** The background job running now, if any. */
  readonly currentJob?: string | null;
  /** Starts a sync unless one is running; returns whether it started. */
  trigger(): boolean;
}

/**
 * Headers that carry secrets. Fastify's default request log doesn't include headers;
 * this keeps them out if a log line ever does.
 */
const REDACTED_LOG_PATHS = ["req.headers.authorization", 'req.headers["cf-access-jwt-assertion"]', "req.headers.cookie"];

export async function buildApp(config: Config, db: Db, opts: AppOptions = {}): Promise<FastifyInstance> {
  const logger = opts.logger
    ? { redact: REDACTED_LOG_PATHS, ...(opts.logStream ? { stream: opts.logStream } : {}) }
    : false;
  const app = Fastify({ logger, bodyLimit: 20 * 1024 * 1024 });

  const guard = makeAccessGuard(config, opts.accessKeys);
  if (guard) {
    app.addHook("onRequest", async (req, reply) => {
      const route = req.url.split("?")[0];
      if (ACCESS_EXEMPT.includes(route)) return;
      return guard(req, reply);
    });
  }

  const images = opts.images ?? new ImageCache(db, config.imageCacheDir, config.imageCacheMaxBytes);

  // Docker's healthcheck calls this every minute; log it only when something is wrong.
  app.get("/api/health", { logLevel: "warn" }, async () => ({
    ok: true,
    version: VERSION,
    steamConfigured: Boolean(config.steamApiKey && config.steamId),
    importEnabled: Boolean(config.syncToken),
    igdbConfigured: Boolean(config.igdbClientId && config.igdbClientSecret),
    authMode: config.authMode,
  }));

  /**
   * Body: the raw contents of Steam's cloud-storage-namespace-1.json.
   * Optional ?steamid= must match STEAM_ID (single-user mode for now).
   */
  app.post<{ Querystring: { steamid?: string } }>("/api/collections/import", async (req, reply) => {
    if (!config.syncToken) {
      return reply.code(503).send({ error: "Import is disabled: set SYNC_TOKEN on the server" });
    }
    if (!bearerMatches(req.headers.authorization, config.syncToken)) {
      return reply.code(401).send({ error: "Bad or missing sync token" });
    }
    if (!config.steamId) {
      return reply.code(503).send({ error: "Set STEAM_ID on the server" });
    }
    const steamId = req.query.steamid ?? config.steamId;
    if (steamId !== config.steamId) {
      return reply.code(400).send({ error: "This server only holds the library of STEAM_ID" });
    }
    let collections;
    try {
      collections = parseCollections(req.body);
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
    replaceCollections(db, steamId, collections);
    return { imported: collections.length };
  });

  app.get("/api/collections", async (_req, reply) => {
    if (!config.steamId) return reply.code(503).send({ error: "Set STEAM_ID on the server" });
    return { collections: listCollections(db, config.steamId) };
  });

  app.get("/api/sync/status", async (_req, reply) => {
    if (!config.steamId) return reply.code(503).send({ error: "Set STEAM_ID on the server" });
    return {
      running: opts.sync?.running ?? false,
      currentJob: opts.sync?.currentJob ?? null,
      jobs: jobStates(db),
      library: libraryProgress(db, config.steamId),
      images: images.stats(),
      snapshots: snapshotSummary(db, config.steamId),
    };
  });

  /** The whole library: games, collection memberships, tag names. Sorted and filtered in the browser. */
  app.get("/api/library", async (_req, reply) => {
    if (!config.steamId) return reply.code(503).send({ error: "Set STEAM_ID on the server" });
    return libraryListing(db, config.steamId, (appid, items) => {
      const v = imageVersions(appid, items);
      return { capsule: v.capsule, header: v.header };
    });
  });

  /** One game's page. Fetches its store page now if the background crawl hasn't reached it. */
  app.get<{ Params: { appid: string } }>("/api/games/:appid", async (req, reply) => {
    if (!config.steamId) return reply.code(503).send({ error: "Set STEAM_ID on the server" });
    const appid = Number(req.params.appid);
    if (!Number.isInteger(appid) || appid <= 0) return reply.code(400).send({ error: "Bad app ID" });
    const app = db.prepare("SELECT type, store_fetched_at FROM apps WHERE appid = ?").get(appid) as
      | { type: string | null; store_fetched_at: number | null }
      | undefined;
    if (!app) return reply.code(404).send({ error: "Not in the library" });
    if (app.store_fetched_at === null && (app.type === null || app.type === "game" || app.type === "mod")) {
      try {
        const details = await getAppDetails(appid, AbortSignal.timeout(10_000));
        db.prepare("UPDATE apps SET store_json = COALESCE(?, store_json), store_fetched_at = ? WHERE appid = ?").run(
          details ? JSON.stringify(trimDetails(details)) : null,
          Math.floor(Date.now() / 1000),
          appid,
        );
      } catch (err) {
        req.log.warn(`store page for ${appid} not fetched: ${(err as Error).message}`);
      }
    }
    const detail = gameDetail(db, config.steamId, appid, imageVersions);
    return detail && { ...detail, tier: tierOf(db, config.steamId, appid) };
  });

  /**
   * Artwork from the on-disk cache (fetched from Steam the first time). With ?v= matching
   * the current version the browser may keep it forever; new artwork gets a new version.
   */
  app.get<{ Params: { appid: string; kind: string; index?: string }; Querystring: { v?: string } }>(
    "/api/img/:appid/:kind/:index?",
    async (req, reply) => {
      const appid = Number(req.params.appid);
      const kind = req.params.kind as ImageKind;
      const index = req.params.index === undefined ? 0 : Number(req.params.index);
      if (!Number.isInteger(appid) || appid <= 0 || !IMAGE_KINDS.includes(kind)) return reply.code(404).send();
      const maxIndex = maxImageIndex(kind);
      if (!Number.isInteger(index) || index < 0 || index > (maxIndex ?? 0) || (maxIndex === null && req.params.index !== undefined)) {
        return reply.code(404).send();
      }
      let img;
      try {
        img = await images.get(appid, kind, index);
      } catch (err) {
        if (err instanceof ImageFetchError) return reply.code(502).send({ error: err.message });
        throw err;
      }
      if (!img) return reply.code(404).header("cache-control", "public, max-age=86400").send();
      const immutable = req.query.v === img.version;
      return reply
        .header("cache-control", immutable ? "public, max-age=31536000, immutable" : "public, max-age=86400")
        .type(img.contentType)
        .send(fs.createReadStream(img.file));
    },
  );

  // --- Randomizer (M3) ---

  /** Spin filters from a query string (pool) or a JSON body (spin). */
  const parseFilters = (input: Record<string, unknown> | undefined): SpinFilters => {
    const raw = input ?? {};
    const tagsIn = raw.tags;
    const tags = (Array.isArray(tagsIn) ? tagsIn : typeof tagsIn === "string" ? tagsIn.split(",") : [])
      .map(Number)
      .filter((n) => Number.isInteger(n) && n > 0)
      .slice(0, 20);
    /** A whole number in range, else undefined. */
    const whole = (v: unknown, min: number, max: number) => {
      const n = typeof v === "string" && v ? Number(v) : v;
      return Number.isInteger(n) && (n as number) >= min && (n as number) <= max ? (n as number) : undefined;
    };
    return {
      tags,
      tagMode: raw.tagMode === "all" ? "all" : "any",
      collection: typeof raw.collection === "string" && raw.collection ? raw.collection : undefined,
      includeHidden: flag(raw.includeHidden),
      excludeVr: flag(raw.excludeVr),
      deck: DECK_FILTERS.includes(raw.deck as DeckFilter) ? (raw.deck as DeckFilter) : undefined,
      maxHours: whole(raw.maxHours, 1, 1000),
      unknownTime: flag(raw.unknownTime),
      coop: raw.coop === "any" || COOP_TYPES.includes(raw.coop as CoopType) ? (raw.coop as CoopType | "any") : undefined,
      players: whole(raw.players, 2, 100),
      seed: typeof raw.seed === "string" && raw.seed.trim() ? raw.seed.slice(0, 200) : undefined,
      taste: flag(raw.taste),
      shot: flag(raw.shot),
    };
  };
  const flag = (v: unknown) => v === true || v === "1" || v === "true";

  const needSteamId = (reply: FastifyReply) => {
    if (!config.steamId) {
      void reply.code(503).send({ error: "Set STEAM_ID on the server" });
      return null;
    }
    return config.steamId;
  };

  app.get("/api/randomizer/settings", async (_req, reply) => {
    const steamId = needSteamId(reply);
    if (!steamId) return;
    return getSettings(db, steamId);
  });

  app.put<{ Body: Record<string, unknown> }>("/api/randomizer/settings", async (req, reply) => {
    const steamId = needSteamId(reply);
    if (!steamId) return;
    const body = req.body ?? {};
    try {
      return saveSettings(db, steamId, {
        excludedCollectionIds: body.excludedCollectionIds as string[] | null | undefined,
        playtimeThresholdMinutes: body.playtimeThresholdMinutes as number | undefined,
        notTonightDays: body.notTonightDays as number | undefined,
      });
    } catch (err) {
      if (err instanceof SettingsError) return reply.code(400).send({ error: err.message });
      throw err;
    }
  });

  /** Pool size and tag counts for the spin panel. */
  app.get<{ Querystring: Record<string, string> }>("/api/pool", async (req, reply) => {
    const steamId = needSteamId(reply);
    if (!steamId) return;
    const pool = buildPool(db, steamId, parseFilters(req.query));
    const names = new Map((db.prepare("SELECT tagid, name FROM tags").all() as { tagid: number; name: string }[]).map((t) => [t.tagid, t.name]));
    const tags = [...pool.tagCounts]
      .filter(([id]) => names.has(id))
      .sort((a, b) => b[1] - a[1] || names.get(a[0])!.localeCompare(names.get(b[0])!))
      .map(([id, count]) => ({ id, name: names.get(id)!, count }));
    return {
      count: pool.games.length,
      tags,
      skippedExclusions: pool.skippedExclusions,
      noTime: pool.noTime,
      /** Whether there is IGDB data to filter by. */
      igdb: db.prepare("SELECT 1 FROM igdb WHERE igdb_id IS NOT NULL LIMIT 1").get() !== undefined,
      taste: { ranked: rankedCount(db, steamId), minimum: MIN_RANKED },
    };
  });

  app.post<{ Body: Record<string, unknown> }>("/api/spin", async (req, reply) => {
    const steamId = needSteamId(reply);
    if (!steamId) return;
    let result;
    try {
      result = spin(db, steamId, parseFilters(req.body), undefined, req.body?.style === "slots" ? "slots" : "strip");
    } catch (err) {
      if (err instanceof TasteError) return reply.code(409).send({ error: err.message });
      throw err;
    }
    if (!result) return reply.code(409).send({ error: "No games match these filters" });
    return result;
  });

  app.get("/api/stats", async (_req, reply) => {
    const steamId = needSteamId(reply);
    if (!steamId) return;
    return statsReport(db, steamId);
  });

  /** Wrapped: ?period=YYYY or YYYY-MM (default: this year), plus the periods worth offering. */
  app.get<{ Querystring: { period?: string } }>("/api/wrapped", async (req, reply) => {
    const steamId = needSteamId(reply);
    if (!steamId) return;
    const period = parsePeriod(req.query.period);
    if (!period) return reply.code(400).send({ error: "period must be a year (2026) or a month (2026-12), not in the future" });
    return { periods: wrappedPeriods(db, steamId), wrapped: wrapped(db, steamId, period) };
  });

  /** Bracket night: games for a bracket now; the winner is recorded as a pick when it's decided. */
  app.post<{ Body: Record<string, unknown> }>("/api/bracket", async (req, reply) => {
    const steamId = needSteamId(reply);
    if (!steamId) return;
    try {
      const b = bracket(db, steamId, parseFilters(req.body), undefined, Number(req.body?.size) || BRACKET_SIZE);
      if (!b) return reply.code(409).send({ error: "A bracket needs at least 2 games in the pool" });
      return b;
    } catch (err) {
      if (err instanceof TasteError) return reply.code(409).send({ error: err.message });
      throw err;
    }
  });

  app.post<{ Body: Record<string, unknown> }>("/api/bracket/winner", async (req, reply) => {
    const steamId = needSteamId(reply);
    if (!steamId) return;
    const appid = Number(req.body?.appid);
    if (!Number.isInteger(appid) || appid <= 0) return reply.code(400).send({ error: "appid must be a game's ID" });
    try {
      return bracketWinner(db, steamId, appid, Number(req.body?.size), parseFilters(req.body));
    } catch (err) {
      if (err instanceof BracketError) return reply.code(409).send({ error: err.message });
      throw err;
    }
  });

  app.post<{ Params: { id: string }; Body: { outcome?: string } }>("/api/picks/:id/outcome", async (req, reply) => {
    const steamId = needSteamId(reply);
    if (!steamId) return;
    const outcome = req.body?.outcome as Outcome;
    if (!OUTCOMES.includes(outcome)) return reply.code(400).send({ error: `outcome must be one of ${OUTCOMES.join(", ")}` });
    if (!setOutcome(db, steamId, Number(req.params.id), outcome)) return reply.code(404).send({ error: "No such pick" });
    return { ok: true };
  });

  app.get<{ Querystring: { limit?: string; before?: string } }>("/api/picks", async (req, reply) => {
    const steamId = needSteamId(reply);
    if (!steamId) return;
    const before = req.query.before ? Number(req.query.before) : undefined;
    return { picks: history(db, steamId, Number(req.query.limit ?? 100) || 100, Number.isInteger(before) ? before : undefined) };
  });

  /** Clears the spin history; Never and Not tonight marks stay. */
  app.delete("/api/picks", async (_req, reply) => {
    const steamId = needSteamId(reply);
    if (!steamId) return;
    return { ok: true, deleted: clearHistory(db, steamId) };
  });

  /** Games kept out by Never and Not tonight. */
  app.get("/api/marks", async (_req, reply) => {
    const steamId = needSteamId(reply);
    if (!steamId) return;
    return { marks: activeMarks(db, steamId) };
  });

  app.delete<{ Params: { appid: string } }>("/api/marks/:appid", async (req, reply) => {
    const steamId = needSteamId(reply);
    if (!steamId) return;
    if (!clearMark(db, steamId, Number(req.params.appid))) return reply.code(404).send({ error: "No mark for that game" });
    return { ok: true };
  });

  // --- Tier list ---

  app.get("/api/tiers", async (_req, reply) => {
    const steamId = needSteamId(reply);
    if (!steamId) return;
    return { tiers: TIERS, entries: listTiers(db, steamId) };
  });

  /** Body: { tier, before? }: before is the game to sit in front of, null for the end; left out, the front. */
  app.put<{ Params: { appid: string }; Body: { tier?: unknown; before?: unknown } }>("/api/tiers/:appid", async (req, reply) => {
    const steamId = needSteamId(reply);
    if (!steamId) return;
    const tier = req.body?.tier;
    if (!isTier(tier)) return reply.code(400).send({ error: `tier must be one of ${TIERS.join(", ")}` });
    const before = req.body?.before;
    if (before !== undefined && before !== null && !(Number.isInteger(before) && (before as number) > 0)) {
      return reply.code(400).send({ error: "before must be an app ID or null" });
    }
    if (!setTier(db, steamId, Number(req.params.appid), tier, undefined, { before: before as number | null | undefined })) {
      return reply.code(404).send({ error: "Not in the library" });
    }
    return { ok: true, tier };
  });

  // --- Achievements ---

  const achievements = opts.achievements ?? (config.steamApiKey && config.steamId ? new AchievementStore(db, config.steamApiKey, config.steamId) : null);

  app.get<{ Params: { appid: string } }>("/api/games/:appid/achievements", async (req, reply) => {
    if (!achievements) return reply.code(503).send({ error: "Set STEAM_API_KEY and STEAM_ID on the server" });
    const appid = Number(req.params.appid);
    if (!Number.isInteger(appid) || appid <= 0) return reply.code(400).send({ error: "Bad app ID" });
    try {
      return await achievements.get(appid);
    } catch (err) {
      if (err instanceof AchievementsError) return reply.code(502).send({ error: err.message });
      throw err;
    }
  });

  app.delete<{ Params: { appid: string } }>("/api/tiers/:appid", async (req, reply) => {
    const steamId = needSteamId(reply);
    if (!steamId) return;
    clearTier(db, steamId, Number(req.params.appid));
    return { ok: true };
  });

  /** Starts a sync now (owned games, then the store crawl). */
  app.post("/api/sync", async (_req, reply) => {
    if (!opts.sync) return reply.code(503).send({ error: "Background sync is not running" });
    if (!config.steamApiKey || !config.steamId) {
      return reply.code(503).send({ error: "Set STEAM_API_KEY and STEAM_ID on the server" });
    }
    const started = opts.sync.trigger();
    return reply.code(started ? 202 : 409).send({ started, running: true });
  });

  const webRoot = opts.webRoot ?? path.resolve(here, "../web");
  if (fs.existsSync(path.join(webRoot, "index.html"))) {
    await app.register(fastifyStatic, { root: webRoot });
    // Single-page app: unknown non-API paths get index.html.
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith("/api/")) return reply.code(404).send({ error: "Not found" });
      return reply.sendFile("index.html");
    });
  }

  return app;
}
