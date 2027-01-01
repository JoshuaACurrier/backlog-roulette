import type { Config } from "./config.js";
import type { Db } from "./db.js";

/**
 * The people with a page on this server. The one whose Steam ID is STEAM_ID is the owner,
 * who is also the admin; everyone else is a friend the admin added. Each page lives at
 * /<username>/, and everything personal in the database is keyed by Steam ID.
 */

export interface User {
  steamId: string;
  username: string;
  name: string;
  /** What they sign in to Cloudflare Access with. The owner's comes from ADMIN_EMAIL instead. */
  email: string | null;
  addedAt: number;
  syncedAt: number | null;
  syncError: string | null;
}

/** First path segments the app uses itself. The page names were the owner's addresses before v1.3 and still redirect. */
const RESERVED = new Set([
  "api", "admin", "assets", "cdn-cgi", "game", "history", "index", "library", "settings", "spin", "static", "stats", "status", "tiers", "wrapped",
]);

export class UserError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

const nowSeconds = () => Math.floor(Date.now() / 1000);

const COLUMNS = `steamid AS steamId, username, name, email, added_at AS addedAt, synced_at AS syncedAt, sync_error AS syncError`;
const one = (db: Db, where: string, value: string) =>
  ({ ...(db.prepare(`SELECT ${COLUMNS} FROM users WHERE ${where}`).get(value) as unknown as User | undefined) }) as Partial<User>;
const found = (u: Partial<User>) => (u.steamId ? (u as User) : null);

export const listUsers = (db: Db): User[] => db.prepare(`SELECT ${COLUMNS} FROM users ORDER BY added_at, username`).all() as unknown as User[];
export const userByName = (db: Db, username: string) => found(one(db, "username = ?", username.toLowerCase()));
export const userBySteamId = (db: Db, steamId: string) => found(one(db, "steamid = ?", steamId));
const userByEmail = (db: Db, email: string) => found(one(db, "email = ?", email));

/** Gives STEAM_ID's owner a page if they have none, as "owner" until the admin renames it. */
export function ensureOwner(db: Db, steamId: string): void {
  if (!steamId || userBySteamId(db, steamId)) return;
  const username = userByName(db, "owner") ? `owner-${steamId.slice(-5)}` : "owner";
  db.prepare("INSERT INTO users (steamid, username, name, added_at) VALUES (?, ?, 'Owner', ?)").run(steamId, username, nowSeconds());
}

function cleanUsername(raw: unknown): string {
  const username = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (!/^[a-z0-9][a-z0-9-]{1,29}$/.test(username)) {
    throw new UserError("The page name needs 2 to 30 letters, numbers or dashes, starting with a letter or number");
  }
  if (RESERVED.has(username)) throw new UserError(`"${username}" is used by the app; pick another page name`);
  return username;
}

function cleanName(raw: unknown, fallback: string): string {
  const name = typeof raw === "string" ? raw.trim().slice(0, 60) : "";
  return name || fallback;
}

function cleanEmail(raw: unknown): string | null {
  const email = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (!email) return null;
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new UserError("That doesn't look like an email address");
  return email;
}

function checkFree(db: Db, config: Config, steamId: string, username: string, email: string | null): void {
  const named = userByName(db, username);
  if (named && named.steamId !== steamId) throw new UserError(`The page name "${username}" is taken`, 409);
  if (!email) return;
  if (config.adminEmails.includes(email)) throw new UserError("That's the admin's email address", 409);
  const mailed = userByEmail(db, email);
  if (mailed && mailed.steamId !== steamId) throw new UserError(`${mailed.name} already uses that email address`, 409);
}

export interface UserInput {
  steamId?: unknown;
  username?: unknown;
  name?: unknown;
  email?: unknown;
}

export function addUser(db: Db, config: Config, input: UserInput): User {
  const steamId = typeof input.steamId === "string" ? input.steamId.trim() : "";
  if (!/^7656\d{13}$/.test(steamId)) throw new UserError("Look up their Steam account first");
  if (config.authMode === "cloudflare-access" && !config.adminEmails.length) {
    throw new UserError("Set ADMIN_EMAIL on the server before adding friends: it's how the server tells you from them", 409);
  }
  const username = cleanUsername(input.username);
  const email = cleanEmail(input.email);
  if (!email && config.authMode === "cloudflare-access") throw new UserError("An email address is needed: it's how they sign in");
  if (userBySteamId(db, steamId)) throw new UserError("That Steam account already has a page", 409);
  checkFree(db, config, steamId, username, email);
  db.prepare("INSERT INTO users (steamid, username, name, email, added_at) VALUES (?, ?, ?, ?, ?)").run(
    steamId, username, cleanName(input.name, username), email, nowSeconds(),
  );
  return userBySteamId(db, steamId)!;
}

/** Changes the fields given. The owner's email can't be set here (ADMIN_EMAIL). */
export function updateUser(db: Db, config: Config, user: User, input: UserInput): User {
  const username = input.username === undefined ? user.username : cleanUsername(input.username);
  const name = input.name === undefined ? user.name : cleanName(input.name, username);
  const isOwner = user.steamId === config.steamId;
  const email = isOwner || input.email === undefined ? user.email : cleanEmail(input.email);
  if (!isOwner && !email && config.authMode === "cloudflare-access") throw new UserError("An email address is needed: it's how they sign in");
  checkFree(db, config, user.steamId, username, email);
  db.prepare("UPDATE users SET username = ?, name = ?, email = ? WHERE steamid = ?").run(username, name, email, user.steamId);
  return userBySteamId(db, user.steamId)!;
}

/** Every table with someone's own data in it. A test checks this against the schema. */
export const PERSONAL_TABLES = [
  "owned_games", "collections", "picks", "exclusions", "settings", "tiers", "achievements", "daily_stats", "play_log", "game_privacy", "users",
];

/** Takes a friend off the server with everything stored about them. Shared store data stays. */
export function removeUser(db: Db, config: Config, user: User): void {
  if (user.steamId === config.steamId) throw new UserError("The owner's page can't be removed");
  db.exec("BEGIN");
  try {
    for (const table of PERSONAL_TABLES) db.prepare(`DELETE FROM ${table} WHERE steamid = ?`).run(user.steamId);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export function recordSync(db: Db, steamId: string, error: string | null, now = nowSeconds()): void {
  if (error === null) db.prepare("UPDATE users SET synced_at = ?, sync_error = NULL WHERE steamid = ?").run(now, steamId);
  else db.prepare("UPDATE users SET sync_error = ? WHERE steamid = ?").run(error, steamId);
}

// --- Who is asking ---

export interface Visitor {
  admin: boolean;
  /** Their own page's Steam ID. */
  steamId: string;
}

/**
 * Who a request comes from, or null when they have no page here. `email` is the one in the
 * verified Cloudflare Access token.
 *
 * With no login (AUTH_MODE=none) everyone is the admin, as before friends existed. The same
 * goes for a server behind Access that has no ADMIN_EMAIL, but only while the owner is
 * alone on it: once there are friends, nobody is the admin by default.
 */
export function identify(db: Db, config: Config, email: string | null): Visitor | null {
  const owner: Visitor = { admin: true, steamId: config.steamId };
  if (config.authMode === "none") return owner;
  const address = email?.toLowerCase() ?? null;
  if (address && config.adminEmails.includes(address)) return owner;
  const friend = address ? userByEmail(db, address) : null;
  if (friend && friend.steamId !== config.steamId) return { admin: false, steamId: friend.steamId };
  if (!config.adminEmails.length && !listUsers(db).some((u) => u.steamId !== config.steamId)) return owner;
  return null;
}
