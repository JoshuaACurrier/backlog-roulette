/** Offset between a 32-bit Steam account ID and an individual SteamID64. */
const STEAMID64_BASE = 76561197960265728n;

/** The folder names under Steam/userdata are 32-bit account IDs. */
export function accountIdToSteamId64(accountId: number | string): string {
  return (STEAMID64_BASE + BigInt(accountId)).toString();
}

export function steamId64ToAccountId(steamId64: string): number {
  return Number(BigInt(steamId64) - STEAMID64_BASE);
}
