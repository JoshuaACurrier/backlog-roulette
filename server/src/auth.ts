import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import { timingSafeEqual } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { Config } from "./config.js";

declare module "fastify" {
  interface FastifyRequest {
    /** The email address in the verified Access token. */
    accessEmail: string | null;
  }
}

export type Guard = (req: FastifyRequest, reply: FastifyReply) => Promise<FastifyReply | void>;

/**
 * With AUTH_MODE=cloudflare-access, every request must carry a valid Cloudflare Access JWT,
 * so a request that reaches the server without going through Access is refused.
 * The token's signature is checked against the team's published keys, along with its
 * issuer, audience and expiry; a token that is merely present is not enough.
 * Returns null when auth is off. `keys` replaces the team's key set (tests only).
 */
export function makeAccessGuard(config: Config, keys?: JWTVerifyGetKey): Guard | null {
  if (config.authMode !== "cloudflare-access") return null;
  if (!config.cfAccessTeamDomain || !config.cfAccessAud) {
    throw new Error("AUTH_MODE=cloudflare-access needs CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD");
  }
  const issuer = `https://${config.cfAccessTeamDomain}`;
  const jwks = keys ?? createRemoteJWKSet(new URL(`${issuer}/cdn-cgi/access/certs`));
  return async (req, reply) => {
    const token = req.headers["cf-access-jwt-assertion"];
    if (typeof token !== "string" || !token) {
      return reply.code(401).send({ error: "Sign in through Cloudflare Access" });
    }
    try {
      const { payload } = await jwtVerify(token, jwks, { issuer, audience: config.cfAccessAud });
      req.accessEmail = typeof payload.email === "string" ? payload.email : null;
    } catch {
      return reply.code(403).send({ error: "Invalid Cloudflare Access token" });
    }
  };
}

/** Constant-time check of an "Authorization: Bearer <token>" header. */
export function bearerMatches(header: string | undefined, expected: string): boolean {
  if (!expected || !header?.startsWith("Bearer ")) return false;
  const given = Buffer.from(header.slice("Bearer ".length).trim());
  const want = Buffer.from(expected);
  return given.length === want.length && timingSafeEqual(given, want);
}
