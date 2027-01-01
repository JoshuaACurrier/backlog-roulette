import "dotenv/config";
import path from "node:path";

export type AuthMode = "none" | "cloudflare-access";

export interface Config {
  host: string;
  port: number;
  dataDir: string;
  /** Steam Web API key (https://steamcommunity.com/dev/apikey). */
  steamApiKey: string;
  /** SteamID64 of the owner: the admin, and the account the API key belongs to. */
  steamId: string;
  /** Bearer token the collections sync script must send. Import is disabled when empty. */
  syncToken: string;
  authMode: AuthMode;
  /** e.g. "myteam.cloudflareaccess.com" */
  cfAccessTeamDomain: string;
  /** The Access application's AUD tag. */
  cfAccessAud: string;
  /** Who the admin signs in to Access as, in lower case. Needed before friends can be added. */
  adminEmails: string[];
  /** Local hour (container TZ) of the nightly sync and backup. */
  syncHour: number;
  /** Twitch application credentials for IGDB (time to beat, co-op details). Off when either is empty. */
  igdbClientId: string;
  igdbClientSecret: string;
  /** Where nightly database snapshots go. */
  backupDir: string;
  /** Snapshots to keep. */
  backupKeep: number;
  /** Optional URL that failure alerts are POSTed to as plain text. */
  notifyUrl: string;
  /** On-disk artwork cache. */
  imageCacheDir: string;
  imageCacheMaxBytes: number;
  /** Fetch every game's grid artwork in the background after a sync. */
  imagePrefill: boolean;
}

function intSetting(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const raw = (env[name] ?? "").trim();
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`${name} must be a whole number from ${min} to ${max}, got "${raw}"`);
  }
  return n;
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
  const dataDir = path.resolve(env.DATA_DIR ?? "./data");
  return {
    host: env.HOST ?? "0.0.0.0",
    port: Number(env.PORT ?? 8080),
    dataDir,
    steamApiKey: (env.STEAM_API_KEY ?? "").trim(),
    steamId,
    syncToken: (env.SYNC_TOKEN ?? "").trim(),
    authMode,
    cfAccessTeamDomain: (env.CF_ACCESS_TEAM_DOMAIN ?? "").replace(/^https?:\/\//, "").replace(/\/+$/, ""),
    cfAccessAud: (env.CF_ACCESS_AUD ?? "").trim(),
    adminEmails: (env.ADMIN_EMAIL ?? "").split(",").map((e) => e.trim().toLowerCase()).filter(Boolean),
    igdbClientId: (env.IGDB_CLIENT_ID ?? "").trim(),
    igdbClientSecret: (env.IGDB_CLIENT_SECRET ?? "").trim(),
    syncHour: intSetting(env, "SYNC_HOUR", 4, 0, 23),
    backupDir: path.resolve(env.BACKUP_DIR?.trim() || path.join(dataDir, "backups")),
    backupKeep: intSetting(env, "BACKUP_KEEP", 7, 1, 365),
    notifyUrl: (env.NOTIFY_URL ?? "").trim(),
    imageCacheDir: path.resolve(env.IMAGE_CACHE_DIR?.trim() || path.join(dataDir, "cache", "images")),
    imageCacheMaxBytes: intSetting(env, "IMAGE_CACHE_MAX_MB", 2048, 50, 1_000_000) * 1024 * 1024,
    imagePrefill: !["0", "false", "no", "off"].includes((env.IMAGE_PREFILL ?? "").trim().toLowerCase()),
  };
}
