import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import fastifyStatic from "@fastify/static";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Config } from "./config.js";
import { replaceCollections, type Db } from "./db.js";
import { gameDetail, libraryListing, libraryProgress, listCollections } from "./library.js";
import { IMAGE_KINDS, ImageCache, ImageFetchError, imageVersions, maxImageIndex, type ImageKind } from "./images.js";
import { findSteamProfile, getAppDetails, getOwnedGames } from "./steam/api.js";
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
import { AchievementsError, AchievementStores } from "./achievements.js";
import { hiddenFromFriends, openFriendsView, setGameHidden } from "./privacy.js";
import { addUser, ensureOwner, identify, listUsers, removeUser, updateUser, userByName, userBySteamId, UserError, type User, type Visitor } from "./users.js";
import { COOP_TYPES, type CoopType } from "./igdb.js";
import { jobStates } from "./sync/scheduler.js";
import { bearerMatches, makeAccessGuard } from "./auth.js";
import { parseCollections } from "./steam/collections.js";
import type { JWTVerifyGetKey } from "jose";

const here = path.dirname(fileURLToPath(import.meta.url));
const VERSION = "1.3.0";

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
  achievements?: AchievementStores;
}

declare module "fastify" {
  interface FastifyRequest {
    visitor: Visitor | null;
    /** Whose page a personal route is about; null when STEAM_ID isn't set. */
    page: User | null;
    /** What to read that page's data from: friends get a view without hidden games. */
    view: Db;
    /** The visitor owns the page, or is the admin. */
    mine: boolean;
  }
  interface FastifyContextConfig {
    /** Friends may use this route on someone else's page. Everything else is for the page's owner and the admin. */
    friends?: boolean;
  }
}

const FRIENDS = { config: { friends: true } };

export interface SyncControl {
  readonly running: boolean;
  /** The background job running now, if any. */
  readonly currentJob?: string | null;
  /** Starts a sync unless one is running; returns whether it started. */
  trigger(): boolean;
  /** Makes a change with no sync running, then starts one. */
  interrupt?<T>(change: () => T): Promise<T>;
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

  ensureOwner(db, config.steamId);
  app.decorateRequest("accessEmail", null);
  app.decorateRequest("visitor", null);
  app.decorateRequest("page", null);
  app.decorateRequest("mine", false);
  app.decorateRequest("view", null as unknown as Db);

  const guard = makeAccessGuard(config, opts.accessKeys);
  if (guard) {
    app.addHook("onRequest", async (req, reply) => {
      const route = req.url.split("?")[0];
      if (ACCESS_EXEMPT.includes(route)) return;
      return guard(req, reply);
    });
  }

  // Everything under /api but the exempt routes and /api/me needs a page on this server.
  app.addHook("onRequest", async (req, reply) => {
    const route = req.url.split("?")[0];
    if (reply.sent || ACCESS_EXEMPT.includes(route)) return;
    req.visitor = identify(db, config, req.accessEmail);
    if (!req.visitor && req.routeOptions.url?.startsWith("/api/") && req.routeOptions.url !== "/api/me") {
      return reply.code(403).send({ error: "There's no page for your account on this server. Ask its owner to add you." });
    }
  });

  // Opened when a friend first looks at someone else's page.
  let friendsView: Db | null = null;
  const openView = (): Db => {
    const file = db.location();
    if (!file) throw new Error("Friends' pages need a database file");
    return (friendsView ??= openFriendsView(file, config.steamId));
  };
  app.addHook("onClose", async () => friendsView?.close());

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
   * The token is the owner's, so an optional ?steamid= must match STEAM_ID. Friends upload the
   * file from their Settings page instead.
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

  const needSteamId = (req: FastifyRequest, reply: FastifyReply) => {
    if (!req.page) {
      void reply.code(503).send({ error: "Set STEAM_ID on the server" });
      return null;
    }
    return req.page.steamId;
  };
  const owns = (view: Db, steamId: string, appid: number) =>
    view.prepare("SELECT 1 FROM owned_games WHERE steamid = ? AND appid = ?").get(steamId, appid) !== undefined;
  const friendsHidden = (steamId: string, appid: number) =>
    hiddenFromFriends(db, steamId, config.steamId).find((g) => g.appid === appid)?.reason ?? null;
  /** A friend's own library sync, in the shape of the job that covers everyone. */
  const friendSync = (u: User) => ({ name: "owned", lastStartedAt: u.syncedAt, lastOkAt: u.syncedAt, lastError: u.syncError, failingSince: null, info: null });
  const achievements = opts.achievements ?? (config.steamApiKey && config.steamId ? new AchievementStores(db, config.steamApiKey) : null);

  /**
   * Everything about one person's library. Registered twice: under /api/u/<username>, and
   * under /api for the owner's page.
   */
  const personal = async (scope: FastifyInstance) => {
    scope.addHook("onRequest", async (req, reply) => {
      const username = (req.params as { user?: string }).user;
      const visitor = req.visitor!;
      req.page = username === undefined ? userBySteamId(db, config.steamId) : userByName(db, username);
      if (username !== undefined && !req.page) return reply.code(404).send({ error: "Nobody here by that name" });
      req.mine = visitor.admin || visitor.steamId === req.page?.steamId;
      if (!req.mine && !req.routeOptions.config.friends) {
        return reply.code(403).send({ error: "Only the page's owner can do that" });
      }
      req.view = req.mine ? db : openView();
    });

    /** The same file as the import, uploaded from the Settings page. */
    scope.post("/collections", async (req, reply) => {
      const steamId = needSteamId(req, reply);
      if (!steamId) return;
      try {
        const collections = parseCollections(req.body);
        replaceCollections(db, steamId, collections);
        return { imported: collections.length };
      } catch (err) {
        return reply.code(400).send({ error: (err as Error).message });
      }
    });

    /** Games friends can't see. */
    scope.get("/privacy", async (req, reply) => {
      const steamId = needSteamId(req, reply);
      if (!steamId) return;
      return { hidden: hiddenFromFriends(db, steamId, config.steamId) };
    });

    scope.put<{ Params: { appid: string }; Body: { hidden?: unknown } }>("/privacy/:appid", async (req, reply) => {
      const steamId = needSteamId(req, reply);
      if (!steamId) return;
      if (typeof req.body?.hidden !== "boolean") return reply.code(400).send({ error: "hidden must be true or false" });
      const appid = Number(req.params.appid);
      if (!setGameHidden(db, steamId, appid, req.body.hidden)) return reply.code(404).send({ error: "Not in the library" });
      return { friendsHidden: friendsHidden(steamId, appid) };
    });

    scope.get("/collections", FRIENDS, async (req, reply) => {
      const steamId = needSteamId(req, reply);
      if (!steamId) return;
      return { collections: listCollections(req.view, steamId) };
    });

    scope.get("/sync/status", async (req, reply) => {
      const steamId = needSteamId(req, reply);
      if (!steamId) return;
      return {
        running: opts.sync?.running ?? false,
        currentJob: opts.sync?.currentJob ?? null,
        jobs: jobStates(db).map((j) => (j.name === "owned" && req.page?.steamId !== config.steamId ? friendSync(req.page!) : j)),
        library: libraryProgress(db, steamId),
        images: images.stats(),
        snapshots: snapshotSummary(db, steamId),
      };
    });

    /** The whole library: games, collection memberships, tag names. Sorted and filtered in the browser. */
    scope.get("/library", FRIENDS, async (req, reply) => {
      const steamId = needSteamId(req, reply);
      if (!steamId) return;
      return libraryListing(req.view, steamId, (appid, items) => {
        const v = imageVersions(appid, items);
        return { capsule: v.capsule, header: v.header };
      });
    });

    /** One game's page. Fetches its store page now if the background crawl hasn't reached it. */
    scope.get<{ Params: { appid: string } }>("/games/:appid", FRIENDS, async (req, reply) => {
      const steamId = needSteamId(req, reply);
      if (!steamId) return;
      const appid = Number(req.params.appid);
      if (!Number.isInteger(appid) || appid <= 0) return reply.code(400).send({ error: "Bad app ID" });
      const app = db.prepare("SELECT type, store_fetched_at FROM apps WHERE appid = ?").get(appid) as
        | { type: string | null; store_fetched_at: number | null }
        | undefined;
      if (!app || (!req.mine && !owns(req.view, steamId, appid))) return reply.code(404).send({ error: "Not in the library" });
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
      const detail = gameDetail(req.view, steamId, appid, imageVersions);
      return detail && { ...detail, tier: tierOf(req.view, steamId, appid), ...(req.mine ? { friendsHidden: friendsHidden(steamId, appid) } : {}) };
    });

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

    scope.get("/randomizer/settings", async (req, reply) => {
      const steamId = needSteamId(req, reply);
      if (!steamId) return;
      return getSettings(db, steamId);
    });

    scope.put<{ Body: Record<string, unknown> }>("/randomizer/settings", async (req, reply) => {
      const steamId = needSteamId(req, reply);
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
    scope.get<{ Querystring: Record<string, string> }>("/pool", async (req, reply) => {
      const steamId = needSteamId(req, reply);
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

    scope.post<{ Body: Record<string, unknown> }>("/spin", async (req, reply) => {
      const steamId = needSteamId(req, reply);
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

    scope.get("/stats", FRIENDS, async (req, reply) => {
      const steamId = needSteamId(req, reply);
      if (!steamId) return;
      return statsReport(req.view, steamId);
    });

    /** Wrapped: ?period=YYYY or YYYY-MM (default: this year), plus the periods worth offering. */
    scope.get<{ Querystring: { period?: string } }>("/wrapped", FRIENDS, async (req, reply) => {
      const steamId = needSteamId(req, reply);
      if (!steamId) return;
      const period = parsePeriod(req.query.period);
      if (!period) return reply.code(400).send({ error: "period must be a year (2026) or a month (2026-12), not in the future" });
      return { periods: wrappedPeriods(req.view, steamId), wrapped: wrapped(req.view, steamId, period) };
    });

    /** Bracket night: games for a bracket now; the winner is recorded as a pick when it's decided. */
    scope.post<{ Body: Record<string, unknown> }>("/bracket", async (req, reply) => {
      const steamId = needSteamId(req, reply);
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

    scope.post<{ Body: Record<string, unknown> }>("/bracket/winner", async (req, reply) => {
      const steamId = needSteamId(req, reply);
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

    scope.post<{ Params: { id: string }; Body: { outcome?: string } }>("/picks/:id/outcome", async (req, reply) => {
      const steamId = needSteamId(req, reply);
      if (!steamId) return;
      const outcome = req.body?.outcome as Outcome;
      if (!OUTCOMES.includes(outcome)) return reply.code(400).send({ error: `outcome must be one of ${OUTCOMES.join(", ")}` });
      if (!setOutcome(db, steamId, Number(req.params.id), outcome)) return reply.code(404).send({ error: "No such pick" });
      return { ok: true };
    });

    scope.get<{ Querystring: { limit?: string; before?: string } }>("/picks", async (req, reply) => {
      const steamId = needSteamId(req, reply);
      if (!steamId) return;
      const before = req.query.before ? Number(req.query.before) : undefined;
      return { picks: history(db, steamId, Number(req.query.limit ?? 100) || 100, Number.isInteger(before) ? before : undefined) };
    });

    /** Clears the spin history; Never and Not tonight marks stay. */
    scope.delete("/picks", async (req, reply) => {
      const steamId = needSteamId(req, reply);
      if (!steamId) return;
      return { ok: true, deleted: clearHistory(db, steamId) };
    });

    /** Games kept out by Never and Not tonight. */
    scope.get("/marks", async (req, reply) => {
      const steamId = needSteamId(req, reply);
      if (!steamId) return;
      return { marks: activeMarks(db, steamId) };
    });

    scope.delete<{ Params: { appid: string } }>("/marks/:appid", async (req, reply) => {
      const steamId = needSteamId(req, reply);
      if (!steamId) return;
      if (!clearMark(db, steamId, Number(req.params.appid))) return reply.code(404).send({ error: "No mark for that game" });
      return { ok: true };
    });

    // --- Tier list ---

    scope.get("/tiers", FRIENDS, async (req, reply) => {
      const steamId = needSteamId(req, reply);
      if (!steamId) return;
      return { tiers: TIERS, entries: listTiers(req.view, steamId) };
    });

    /** Body: { tier, before? }: before is the game to sit in front of, null for the end; left out, the front. */
    scope.put<{ Params: { appid: string }; Body: { tier?: unknown; before?: unknown } }>("/tiers/:appid", async (req, reply) => {
      const steamId = needSteamId(req, reply);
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

    scope.get<{ Params: { appid: string } }>("/games/:appid/achievements", FRIENDS, async (req, reply) => {
      const steamId = needSteamId(req, reply);
      if (!steamId) return;
      if (!achievements) return reply.code(503).send({ error: "Set STEAM_API_KEY and STEAM_ID on the server" });
      const appid = Number(req.params.appid);
      if (!Number.isInteger(appid) || appid <= 0) return reply.code(400).send({ error: "Bad app ID" });
      if (!req.mine && !owns(req.view, steamId, appid)) return reply.code(404).send({ error: "Not in the library" });
      try {
        return await achievements.for(steamId).get(appid);
      } catch (err) {
        if (err instanceof AchievementsError) return reply.code(502).send({ error: err.message });
        throw err;
      }
    });

    scope.delete<{ Params: { appid: string } }>("/tiers/:appid", async (req, reply) => {
      const steamId = needSteamId(req, reply);
      if (!steamId) return;
      clearTier(db, steamId, Number(req.params.appid));
      return { ok: true };
    });

    /** Starts a sync now (owned games, then the store crawl). */
    scope.post("/sync", async (req, reply) => {
      if (!opts.sync) return reply.code(503).send({ error: "Background sync is not running" });
      if (!config.steamApiKey || !config.steamId) {
        return reply.code(503).send({ error: "Set STEAM_API_KEY and STEAM_ID on the server" });
      }
      const started = opts.sync.trigger();
      return reply.code(started ? 202 : 409).send({ started, running: true });
    });
  };
  await app.register(personal, { prefix: "/api" });
  await app.register(personal, { prefix: "/api/u/:user" });

  // --- People ---

  /** Who's asking, and whose pages there are. Answers people without a page too, so the app can say so. */
  app.get("/api/me", async (req) => {
    const v = req.visitor;
    const own = v && userBySteamId(db, v.steamId);
    return {
      member: v !== null,
      admin: v?.admin ?? false,
      username: own ? own.username : null,
      people: v ? listUsers(db).map((u) => ({ username: u.username, name: u.name })) : [],
    };
  });

  await app.register(
    async (admin) => {
      admin.addHook("onRequest", async (req, reply) => {
        if (!req.visitor?.admin) return reply.code(403).send({ error: "Only the admin can do that" });
      });
      admin.setErrorHandler((err, _req, reply) => {
        if (err instanceof UserError) return reply.code(err.status).send({ error: err.message });
        throw err;
      });
      /** Runs a change to who's here between syncs, then syncs. */
      const change = <T>(fn: () => T): Promise<T> => opts.sync?.interrupt?.(fn) ?? Promise.resolve().then(fn);
      const named = (username: string): User => {
        const user = userByName(db, username);
        if (!user) throw new UserError("Nobody here by that name", 404);
        return user;
      };

      admin.get("/users", async () => {
        const games = new Map(
          (db.prepare("SELECT steamid, COUNT(*) AS n FROM owned_games GROUP BY steamid").all() as { steamid: string; n: number }[]).map((r) => [r.steamid, r.n]),
        );
        return {
          authMode: config.authMode,
          adminEmailSet: config.adminEmails.length > 0,
          users: listUsers(db).map((u) => ({ ...u, owner: u.steamId === config.steamId, games: games.get(u.steamId) ?? 0 })),
        };
      });

      /** Finds a Steam account and says whether its games can be read, before anything is saved. */
      admin.post<{ Body: { steam?: unknown } }>("/lookup", async (req, reply) => {
        if (!config.steamApiKey) return reply.code(503).send({ error: "Set STEAM_API_KEY on the server" });
        const steam = typeof req.body?.steam === "string" ? req.body.steam : "";
        const signal = AbortSignal.timeout(20_000);
        let profile;
        try {
          profile = await findSteamProfile(config.steamApiKey, steam, signal);
        } catch (err) {
          req.log.warn(`Steam lookup failed: ${(err as Error).message}`);
          return reply.code(502).send({ error: "Steam couldn't be reached. Try again in a minute." });
        }
        if (!profile) return reply.code(404).send({ error: "Steam has no account by that ID, address or custom name" });
        const games = await getOwnedGames(config.steamApiKey, profile.steamId, signal).then(
          (g) => g.length,
          () => null,
        );
        return { ...profile, games };
      });

      admin.post<{ Body: Record<string, unknown> }>("/users", async (req, reply) => {
        const user = await change(() => addUser(db, config, req.body ?? {}));
        return reply.code(201).send(user);
      });

      admin.patch<{ Params: { user: string }; Body: Record<string, unknown> }>("/users/:user", async (req) =>
        updateUser(db, config, named(req.params.user), req.body ?? {}),
      );

      admin.delete<{ Params: { user: string } }>("/users/:user", async (req) => {
        const user = named(req.params.user);
        if (user.steamId === config.steamId) throw new UserError("The owner's page can't be removed");
        await change(() => removeUser(db, config, user));
        return { ok: true };
      });
    },
    { prefix: "/api/admin" },
  );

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
