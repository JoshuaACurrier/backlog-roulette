import Fastify, { type FastifyInstance } from "fastify";
import fastifyStatic from "@fastify/static";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Config } from "./config.js";
import { listCollections, replaceCollections, type Db } from "./db.js";
import { bearerMatches, makeAccessGuard } from "./auth.js";
import { parseCollections } from "./steam/collections.js";
import type { JWTVerifyGetKey } from "jose";

const here = path.dirname(fileURLToPath(import.meta.url));
const VERSION = "0.1.0";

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

  app.get("/api/health", async () => ({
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
