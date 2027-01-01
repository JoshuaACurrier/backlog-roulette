import { apiPath } from "./session";

/** Types and fetchers for the server's API. */

/** Who's signed in, and everyone with a page here. */
export interface Me {
  member: boolean;
  admin: boolean;
  username: string | null;
  people: { username: string; name: string }[];
}

export interface AdminUser {
  steamId: string;
  username: string;
  name: string;
  email: string | null;
  syncedAt: number | null;
  syncError: string | null;
  owner: boolean;
  games: number;
}

export interface SteamLookup {
  steamId: string;
  name: string;
  isPublic: boolean;
  /** Null when Steam won't say. */
  games: number | null;
}

/** Why friends can't see a game. */
export type HiddenReason = "collection" | "steam" | "unknown" | "unchecked" | "manual";
export const HIDDEN_REASONS: Record<HiddenReason, string> = {
  collection: "in your Hidden collection",
  steam: "private in Steam",
  unknown: "Steam couldn't say if it's private",
  unchecked: "not checked with Steam yet",
  manual: "your choice",
};

export interface Health {
  ok: boolean;
  version: string;
  steamConfigured: boolean;
  importEnabled: boolean;
  igdbConfigured: boolean;
  authMode: string;
}

export interface CollectionSummary {
  id: string;
  name: string;
  kind: string;
  count: number | null;
  note?: string;
  importedAt: number;
}

export interface JobState {
  name: string;
  lastStartedAt: number | null;
  lastOkAt: number | null;
  lastError: string | null;
  failingSince: number | null;
}

export interface SyncStatus {
  running: boolean;
  currentJob: string | null;
  jobs: JobState[];
  library: {
    owned: number;
    storeItems: { done: number; total: number };
    storeDetails: { done: number; total: number };
    igdb: { done: number; total: number };
    tags: number;
  };
  images: { images: number; bytes: number; maxBytes: number };
  snapshots?: { days: number; since: string | null; playLogDays: number };
}

/** Steam user reviews. */
export interface Reviews {
  percent: number;
  count: number;
  label: string | null;
}

export interface LibraryGame {
  appid: number;
  name: string;
  type: string | null;
  playtime: number;
  lastPlayed: number | null;
  release: number | null;
  /** Time to beat: normal, else rushed. */
  time: { seconds: number; submissions: number } | null;
  reviews: Reviews | null;
  coop: Coop | null;
  /** Steam Deck rating: 3 Verified, 2 Playable, 1 Unsupported, 0 or null unknown. */
  deck: number | null;
  tags: number[];
  img: { capsule: string | null; header: string | null };
}

export interface LibraryCollection {
  id: string;
  name: string;
  kind: string;
  members: number[] | null;
}

export interface Library {
  games: LibraryGame[];
  collections: LibraryCollection[];
  tags: Record<string, string>;
}

/** IGDB's average times, in seconds. */
export interface GameTime {
  rushed: number | null;
  normal: number | null;
  complete: number | null;
  submissions: number;
}

export type CoopType = "online" | "local" | "lan";

export interface Coop {
  /** Empty: co-op of an unknown kind. */
  types: CoopType[];
  onlineMax: number | null;
  localMax: number | null;
  campaign: boolean;
  dropIn: boolean;
  splitScreen: boolean;
}

export interface GameDetail {
  appid: number;
  name: string;
  type: string | null;
  owned: boolean;
  playtime: number;
  lastPlayed: number | null;
  release: string | null;
  developers: string[];
  publishers: string[];
  shortDescription: string | null;
  about: string | null;
  genres: string[];
  tags: { id: number; name: string }[];
  collections: { id: string; name: string }[];
  screenshots: { index: number; full: string }[];
  metacritic: number | null;
  website: string | null;
  /** Steam Deck rating: 3 Verified, 2 Playable, 1 Unsupported, 0 or null unknown. */
  deckCompat: number | null;
  img: { capsule: string | null; header: string | null; hero: string | null };
  time: GameTime | null;
  coop: Coop | null;
  reviews: Reviews | null;
  storeLoaded: boolean;
  tier: Tier | null;
  /** Only for the page's owner: why friends can't see it, or null. */
  friendsHidden?: HiddenReason | null;
}

export async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(apiPath(url));
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(body?.error ?? `${url}: HTTP ${res.status}`);
  }
  return res.json() as Promise<T>;
}

/** Image URL for the cache; the version lets the browser keep it for good. */
export function imageUrl(appid: number, kind: "capsule" | "header" | "hero", version: string | null): string | null {
  return version ? `/api/img/${appid}/${kind}?v=${version}` : null;
}

/** Types that count as something to play (delisted apps have none and count too). */
export const PLAYABLE = new Set(["game", "mod"]);
export const isPlayable = (g: { type: string | null }) => g.type === null || PLAYABLE.has(g.type);

export function formatPlaytime(minutes: number): string {
  if (minutes === 0) return "never played";
  if (minutes < 60) return `${minutes} min`;
  const hours = minutes / 60;
  return `${hours < 10 ? hours.toFixed(1) : Math.round(hours).toLocaleString()} h`;
}

export function formatDate(seconds: number | null): string {
  return seconds ? new Date(seconds * 1000).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }) : "—";
}

// --- Randomizer (M3) ---

export interface RandomizerSettings {
  excludedCollectionIds: string[];
  excludedCustomized: boolean;
  playtimeThresholdMinutes: number;
  notTonightDays: number;
}

export interface PoolInfo {
  count: number;
  tags: { id: number; name: string; count: number }[];
  skippedExclusions: string[];
  /** With a time limit: games matching everything else that have no time to beat. */
  noTime: number;
  /** Whether there is IGDB data to filter by. */
  igdb: boolean;
  /** Ranked games, and how many a taste-weighted spin needs. */
  taste?: { ranked: number; minimum: number };
}

export interface SpinGame {
  appid: number;
  name: string;
  img: { capsule: string | null; header: string | null; hero: string | null };
}

export interface SpinResult {
  pickId: number;
  game: SpinGame;
  reel: SpinGame[];
  pickIndex: number;
  poolSize: number;
  seed?: { phrase: string; digest: string; roll: number };
  slots?: { genre: SlotReel; era: SlotReel };
  taste?: { boost: number; liked: string[]; disliked: string[] };
  /** Set in the browser when the pick won a bracket. */
  bracketSize?: number;
}

export interface SlotReel {
  label: string;
  strip: string[];
  count: number;
}

export type SpinStyle = "strip" | "slots";

export interface BracketGame extends SpinGame {
  tags: string[];
  year: number | null;
  deckCompat: number | null;
}

export interface Bracket {
  games: BracketGame[];
  poolSize: number;
  seed?: { phrase: string; digest: string };
}

export type DeckFilter = "verified" | "playable";

export const DECK_LABELS: Record<number, string> = { 3: "Deck Verified", 2: "Deck Playable", 1: "Deck Unsupported" };

export type Outcome = "play" | "reroll" | "not_tonight" | "never";

export interface SpinFilters {
  tags?: number[];
  tagMode?: "any" | "all";
  collection?: string;
  includeHidden?: boolean;
  excludeVr?: boolean;
  deck?: DeckFilter;
  maxHours?: number;
  unknownTime?: boolean;
  coop?: CoopType | "any";
  players?: number;
  seed?: string;
  taste?: boolean;
  /** Played 1–3 hours, untouched for a year: the "give it another shot" pool. */
  shot?: boolean;
  bracket?: number;
}

export interface HistoryEntry {
  id: number;
  appid: number;
  name: string;
  pickedAt: number;
  outcome: Outcome | null;
  outcomeAt: number | null;
  playtimeAtPick: number | null;
  playtimeNow: number | null;
  filters: SpinFilters | null;
  img: { capsule: string | null; header: string | null };
}

export interface Mark {
  appid: number;
  name: string;
  kind: "never" | "not_tonight";
  until: number | null;
}

export const OUTCOME_LABELS: Record<Outcome, string> = {
  play: "Played",
  reroll: "Rerolled",
  not_tonight: "Not tonight",
  never: "Never",
};

export async function sendJson<T>(method: "POST" | "PUT" | "PATCH" | "DELETE", url: string, body?: unknown): Promise<T> {
  const res = await fetch(apiPath(url), {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data;
}

// --- Tier list ---

export type Tier = "s" | "a" | "b" | "c" | "d" | "f" | "never";

export interface TierEntry {
  appid: number;
  tier: Tier;
  placedAt: number;
  position: number;
}

export const TIERS: { id: Tier; label: string; color: string; ink: string }[] = [
  { id: "s", label: "S", color: "#ff7f7f", ink: "#2a0d0d" },
  { id: "a", label: "A", color: "#ffbf7f", ink: "#2a1a0a" },
  { id: "b", label: "B", color: "#ffdf7f", ink: "#2a220a" },
  { id: "c", label: "C", color: "#f4f47a", ink: "#26260a" },
  { id: "d", label: "D", color: "#bfff7f", ink: "#16260a" },
  { id: "f", label: "F", color: "#8fb8ff", ink: "#0b1a33" },
  { id: "never", label: "Never again", color: "#4a505c", ink: "#f0f2f5" },
];
export const TIER_BY_ID = new Map(TIERS.map((t) => [t.id, t]));

/**
 * Puts a game in a tier, or takes it off the list with null. before: the game to sit in
 * front of, or null for the end of the tier; left out, the front.
 */
export function saveTier(appid: number, tier: Tier | null, before?: number | null): Promise<unknown> {
  return tier
    ? sendJson("PUT", `/api/tiers/${appid}`, before === undefined ? { tier } : { tier, before })
    : sendJson("DELETE", `/api/tiers/${appid}`);
}

// --- Achievements ---

export interface Achievement {
  index: number;
  apiName: string;
  name: string;
  description: string;
  hidden: boolean;
  achieved: boolean;
  unlockTime: number | null;
  percent: number | null;
  iconV: string | null;
  iconGrayV: string | null;
}

export interface Achievements {
  appid: number;
  has: boolean;
  total: number;
  unlocked: number;
  items: Achievement[];
  fetchedAt: number;
  stale?: string;
}
