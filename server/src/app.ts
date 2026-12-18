import Fastify, { type FastifyInstance } from "fastify";
import fastifyStatic from "@fastify/static";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Config } from "./config.js";
import { replaceCollections, type Db } from "./db.js";
import { gameDetail, libraryListing, libraryProgress, listCollections } from "./library.js";
import { IMAGE_KINDS, ImageCache, ImageFetchError, imageVersions, type ImageKind } from "./images.js";
import { getAppDetails } from "./steam/api.js";
import { trimDetails } from "./sync/store.js";
import { jobStates } from "./sync/scheduler.js";
import { bearerMatches, makeAccessGuard } from "./auth.js";
import { parseCollections } from "./steam/collections.js";
import type { JWTVerifyGetKey } from "jose";

const here = path.dirname(fileURLToPath(import.meta.url));
const VERSION = "0.3.0";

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
    return gameDetail(db, config.steamId, appid, imageVersions);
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
      if (!Number.isInteger(index) || index < 0 || index > 50 || (kind !== "shot" && req.params.index !== undefined)) {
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
