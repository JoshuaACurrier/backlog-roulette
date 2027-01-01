/**
 * Thin clients for the Steam Web API and store. Error messages never include the request
 * URL's query string, so the API key can't leak into logs or alerts.
 */

/** How long one Steam request may take. */
export const REQUEST_TIMEOUT_MS = 15_000;

export class SteamApiError extends Error {
  constructor(
    public readonly endpoint: string,
    public readonly status: number,
    detail = "",
  ) {
    super(`Steam ${endpoint} failed with HTTP ${status}${detail ? `: ${detail}` : ""}`);
  }

  /** Steam answers too many requests with 429, and the store sometimes with 403. */
  get rateLimited(): boolean {
    return this.status === 429;
  }
}

/** Combines the caller's signal (shutdown) with the per-request timeout. */
function requestSignal(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/** One request: the response, or a SteamApiError without the URL for network failures. */
async function request(base: string, endpoint: string, params: Record<string, string>, signal?: AbortSignal): Promise<Response> {
  const url = new URL(`${base}/${endpoint}`);
  url.search = new URLSearchParams(params).toString();
  try {
    return await fetch(url, { headers: { accept: "application/json" }, signal: requestSignal(signal) });
  } catch (err) {
    // Rethrow aborts as they are; anything else loses the URL (fetch errors can carry it).
    if (signal?.aborted) throw signal.reason;
    const name = (err as Error).name;
    throw new SteamApiError(endpoint, 0, name === "TimeoutError" ? "timed out" : "network error");
  }
}

async function getJson(
  base: string,
  endpoint: string,
  params: Record<string, string>,
  signal?: AbortSignal,
): Promise<unknown> {
  const res = await request(base, endpoint, params, signal);
  if (!res.ok) {
    const hint = res.status === 403 ? "forbidden (bad STEAM_API_KEY, or the store is rate limiting)" : res.status === 429 ? "rate limited" : "";
    throw new SteamApiError(endpoint, res.status, hint);
  }
  return res.json();
}

const API = "https://api.steampowered.com";
const STORE = "https://store.steampowered.com";

export interface OwnedGame {
  appid: number;
  name: string;
  /** Minutes. */
  playtime_forever: number;
  /** Unix seconds; 0 when never played. */
  rtime_last_played?: number;
  img_icon_url?: string;
}

/**
 * Every game the account owns. Needs the profile's "Game details" privacy setting to be
 * public; a private profile returns an empty response, which we report as an error.
 */
export async function getOwnedGames(apiKey: string, steamId: string, signal?: AbortSignal): Promise<OwnedGame[]> {
  const body = (await getJson(
    API,
    "IPlayerService/GetOwnedGames/v1/",
    {
      key: apiKey,
      steamid: steamId,
      include_appinfo: "1",
      include_played_free_games: "1",
      format: "json",
    },
    signal,
  )) as { response?: { game_count?: number; games?: OwnedGame[] } };
  const response = body.response ?? {};
  if (response.games === undefined && response.game_count === undefined) {
    throw new Error(
      "Steam returned no game list. Set the Steam profile's Game details to Public, and check STEAM_ID.",
    );
  }
  return response.games ?? [];
}

/**
 * Store item types (IStoreBrowseService `type`), named from what owned apps of each type
 * turned out to be. Unlisted ones are stored as "type-<n>". Apps the store no longer
 * lists have no type at all.
 */
export const STORE_TYPES: Record<number, string> = {
  0: "game",
  1: "demo", // trials
  2: "mod", // e.g. Portal Stories: VR; playable games
  4: "dlc",
  6: "software", // RPG Maker, Wallpaper Engine, Aseprite
  11: "music", // soundtracks
  12: "playtest", // playtests, public test servers
  14: "game", // seen only on games with an older store listing (Civilization IV, NWN2)
};

/** Types that count as something to play; null (delisted) counts too. */
export const PLAYABLE_TYPES = ["game", "mod"];

export interface StoreItem {
  appid?: number;
  id?: number;
  /** 1 when the store knows the item; delisted apps come back without it. */
  success?: number;
  name?: string;
  /** 0 game, 4 DLC, 11 soundtrack, ... */
  type?: number;
  tagids?: number[];
  tags?: { tagid: number; weight: number }[];
  categories?: {
    supported_player_categoryids?: number[];
    feature_categoryids?: number[];
    controller_categoryids?: number[];
  };
  basic_info?: {
    short_description?: string;
    publishers?: { name: string }[];
    developers?: { name: string }[];
    franchises?: { name: string }[];
  };
  assets?: Record<string, string | number> & { asset_url_format?: string };
  /** original_release_date is 0, not missing, when Steam has none: read it with ||. */
  release?: { steam_release_date?: number; original_release_date?: number };
  /** steam_deck_compat_category: 3 Verified, 2 Playable, 1 Unsupported, 0 Unknown. */
  platforms?: { steam_deck_compat_category?: number; [key: string]: unknown };
  /** User reviews in every language, without the off-topic ones Steam filters out. */
  reviews?: { summary_filtered?: { review_count?: number; percent_positive?: number; review_score_label?: string } };
  [key: string]: unknown;
}

/** Most apps one GetItems call should ask for. */
export const STORE_ITEMS_BATCH = 50;

/**
 * Batched store data (type, tags, categories, basic info, assets, release date, reviews) from the
 * store's own browse service. Undocumented by Valve but used by the Steam store itself;
 * no API key needed.
 */
export async function getStoreItems(appids: number[], signal?: AbortSignal, countryCode = "US"): Promise<StoreItem[]> {
  const input = {
    ids: appids.map((appid) => ({ appid })),
    context: { language: "english", country_code: countryCode },
    data_request: {
      include_tag_count: 20,
      include_basic_info: true,
      include_assets: true,
      include_release: true,
      include_categories: true,
      include_platforms: true,
      include_reviews: true,
    },
  };
  const body = (await getJson(API, "IStoreBrowseService/GetItems/v1/", { input_json: JSON.stringify(input) }, signal)) as {
    response?: { store_items?: StoreItem[] };
  };
  return body.response?.store_items ?? [];
}

/** All store tag IDs and their English names. */
export async function getTagList(signal?: AbortSignal): Promise<{ tagid: number; name: string }[]> {
  const body = (await getJson(API, "IStoreService/GetTagList/v1/", { language: "english" }, signal)) as {
    response?: { tags?: { tagid: number; name: string }[] };
  };
  return body.response?.tags ?? [];
}

export interface AppDetails {
  type?: string;
  name?: string;
  short_description?: string;
  about_the_game?: string;
  developers?: string[];
  publishers?: string[];
  genres?: { id: string; description: string }[];
  categories?: { id: number; description: string }[];
  screenshots?: { id: number; path_thumbnail: string; path_full: string }[];
  release_date?: { coming_soon: boolean; date: string };
  metacritic?: { score: number; url?: string };
  website?: string | null;
  achievements?: { total?: number };
  [key: string]: unknown;
}

/**
 * The store page's details for one app. Rate limited by Valve to roughly 200 requests per
 * 5 minutes; crawl slowly. Returns null when the store has no page for the app.
 */
export async function getAppDetails(appid: number, signal?: AbortSignal, countryCode = "US"): Promise<AppDetails | null> {
  const body = (await getJson(STORE, "api/appdetails", { appids: String(appid), l: "english", cc: countryCode }, signal)) as Record<
    string,
    { success?: boolean; data?: AppDetails } | undefined
  > | null;
  const entry = body?.[String(appid)];
  return entry?.success && entry.data ? entry.data : null;
}

// --- Achievements ---

export interface PlayerAchievement {
  apiname: string;
  achieved: number;
  /** Unix seconds; 0 when locked. */
  unlocktime: number;
  name?: string;
  description?: string;
}

/**
 * The player's achievements for one game, with English names. Null when the game has none
 * (Steam answers 400 "Requested app has no stats"). A private profile throws a 403.
 */
export async function getPlayerAchievements(
  apiKey: string,
  steamId: string,
  appid: number,
  signal?: AbortSignal,
): Promise<PlayerAchievement[] | null> {
  const endpoint = "ISteamUserStats/GetPlayerAchievements/v1/";
  const res = await request(API, endpoint, { key: apiKey, steamid: steamId, appid: String(appid), l: "english" }, signal);
  const text = await res.text();
  if (res.status === 400 && /no stats/i.test(text)) return null;
  if (!res.ok) {
    throw new SteamApiError(endpoint, res.status, res.status === 403 ? "forbidden (the profile's Game details may not be Public)" : "");
  }
  const body = JSON.parse(text) as { playerstats?: { achievements?: PlayerAchievement[]; success?: boolean } };
  return body.playerstats?.achievements ?? null;
}

export interface SchemaAchievement {
  /** The API name. */
  name: string;
  displayName?: string;
  description?: string;
  hidden?: number;
  icon?: string;
  icongray?: string;
}

/** A game's achievement definitions: names, icons and which are hidden. Empty when it has none. */
export async function getAchievementSchema(apiKey: string, appid: number, signal?: AbortSignal): Promise<SchemaAchievement[]> {
  const body = (await getJson(API, "ISteamUserStats/GetSchemaForGame/v2/", { key: apiKey, appid: String(appid), l: "english" }, signal)) as {
    game?: { availableGameStats?: { achievements?: SchemaAchievement[] } };
  };
  return body.game?.availableGameStats?.achievements ?? [];
}

/** The share of all players who have each achievement, in percent. Empty when Steam has none. */
export async function getGlobalAchievementPercentages(appid: number, signal?: AbortSignal): Promise<Map<string, number>> {
  const endpoint = "ISteamUserStats/GetGlobalAchievementPercentagesForApp/v2/";
  const res = await request(API, endpoint, { gameid: String(appid) }, signal);
  if (res.status === 403 || res.status === 400) return new Map();
  if (!res.ok) throw new SteamApiError(endpoint, res.status);
  const body = (await res.json()) as { achievementpercentages?: { achievements?: { name: string; percent: number | string }[] } };
  return new Map((body.achievementpercentages?.achievements ?? []).map((a) => [a.name, Number(a.percent)]));
}

export interface SteamProfile {
  steamId: string;
  name: string;
  /** Whether the profile itself is public; Game details has its own setting. */
  isPublic: boolean;
}

/**
 * The account behind what people paste: a SteamID64, a profile address, or a custom
 * profile name. Null when Steam knows no such account.
 */
export async function findSteamProfile(apiKey: string, input: string, signal?: AbortSignal): Promise<SteamProfile | null> {
  const text = input.trim().replace(/^(https?:\/\/)?(www\.)?steamcommunity\.com\//i, "");
  const given = /^(?:profiles\/)?(\d{17})(?:[/?#].*)?$/.exec(text)?.[1];
  let steamId = given;
  if (!steamId) {
    const vanity = /^(?:id\/)?([\w-]{2,64})(?:[/?#].*)?$/.exec(text)?.[1];
    if (!vanity) return null;
    const found = (await getJson(API, "ISteamUser/ResolveVanityURL/v1/", { key: apiKey, vanityurl: vanity }, signal)) as {
      response?: { success?: number; steamid?: string };
    };
    if (found.response?.success !== 1 || !found.response.steamid) return null;
    steamId = found.response.steamid;
  }
  const body = (await getJson(API, "ISteamUser/GetPlayerSummaries/v2/", { key: apiKey, steamids: steamId }, signal)) as {
    response?: { players?: { steamid: string; personaname?: string; communityvisibilitystate?: number }[] };
  };
  const p = body.response?.players?.[0];
  return p ? { steamId: p.steamid, name: p.personaname ?? "", isPublic: p.communityvisibilitystate === 3 } : null;
}
