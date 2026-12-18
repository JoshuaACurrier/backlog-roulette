import "dotenv/config";
import path from "node:path";

export type AuthMode = "none" | "cloudflare-access";

export interface Config {
  host: string;
  port: number;
  dataDir: string;
  /** Steam Web API key (https://steamcommunity.com/dev/apikey). */
  steamApiKey: string;
  /** SteamID64 of the library owner (single-user mode). */
  steamId: string;
  /** Bearer token the collections sync script must send. Import is disabled when empty. */
  syncToken: string;
  authMode: AuthMode;
  /** e.g. "myteam.cloudflareaccess.com" */
  cfAccessTeamDomain: string;
  /** The Access application's AUD tag. */
  cfAccessAud: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const authMode = (env.AUTH_MODE ?? "none") as AuthMode;
  if (authMode !== "none" && authMode !== "cloudflare-access") {
    throw new Error(`AUTH_MODE must be "none" or "cloudflare-access", got "${authMode}"`);
  }
  const steamId = (env.STEAM_ID ?? "").trim();
  if (steamId && !/^\d{17}$/.test(steamId)) {
    throw new Error("STEAM_ID must be a 17-digit SteamID64 (e.g. 7656119xxxxxxxxxx)");
  }
  return {
    host: env.HOST ?? "0.0.0.0",
    port: Number(env.PORT ?? 8080),
    dataDir: path.resolve(env.DATA_DIR ?? "./data"),
    steamApiKey: (env.STEAM_API_KEY ?? "").trim(),
    steamId,
    syncToken: (env.SYNC_TOKEN ?? "").trim(),
    authMode,
    cfAccessTeamDomain: (env.CF_ACCESS_TEAM_DOMAIN ?? "").replace(/^https?:\/\//, "").replace(/\/+$/, ""),
    cfAccessAud: (env.CF_ACCESS_AUD ?? "").trim(),
  };
}
