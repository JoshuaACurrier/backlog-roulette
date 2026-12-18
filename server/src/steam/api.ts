/**
 * Thin clients for the Steam Web API. Error messages never include the request URL's
 * query string, so the API key can't leak into logs.
 */

export class SteamApiError extends Error {
  constructor(
    public readonly endpoint: string,
    public readonly status: number,
    detail = "",
  ) {
    super(`Steam API ${endpoint} failed with HTTP ${status}${detail ? `: ${detail}` : ""}`);
  }
}

async function getJson(endpoint: string, params: Record<string, string>): Promise<unknown> {
  const url = new URL(`https://api.steampowered.com/${endpoint}`);
  url.search = new URLSearchParams(params).toString();
  const res = await fetch(url, { headers: { accept: "application/json" } });
  if (!res.ok) {
    const hint = res.status === 403 ? "check STEAM_API_KEY" : res.status === 429 ? "rate limited" : "";
    throw new SteamApiError(endpoint, res.status, hint);
  }
  return res.json();
}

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
export async function getOwnedGames(apiKey: string, steamId: string): Promise<OwnedGame[]> {
  const body = (await getJson("IPlayerService/GetOwnedGames/v1/", {
    key: apiKey,
    steamid: steamId,
    include_appinfo: "1",
    include_played_free_games: "1",
    format: "json",
  })) as { response?: { game_count?: number; games?: OwnedGame[] } };
  const response = body.response ?? {};
  if (response.games === undefined && response.game_count === undefined) {
    throw new Error(
      "Steam returned no game list. Set the Steam profile's Game details to Public, and check STEAM_ID.",
    );
  }
  return response.games ?? [];
}

export interface StoreItem {
  appid?: number;
  id?: number;
  name?: string;
  type?: number;
  success?: number;
  tagids?: number[];
  tags?: { tagid: number; weight: number }[];
  basic_info?: {
    short_description?: string;
    publishers?: { name: string }[];
    developers?: { name: string }[];
  };
  [key: string]: unknown;
}

/**
 * Batched store data (tags, basic info) from the store's own browse service. Undocumented
 * by Valve but used by the Steam store itself; no API key needed.
 */
export async function getStoreItems(appids: number[], countryCode = "US"): Promise<StoreItem[]> {
  const input = {
    ids: appids.map((appid) => ({ appid })),
    context: { language: "english", country_code: countryCode },
    data_request: { include_tag_count: 20, include_basic_info: true },
  };
  const body = (await getJson("IStoreBrowseService/GetItems/v1/", {
    input_json: JSON.stringify(input),
  })) as { response?: { store_items?: StoreItem[] } };
  return body.response?.store_items ?? [];
}
