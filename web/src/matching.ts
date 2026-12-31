/**
 * The filters the library shares with the spin, applied in the browser. The rules are the
 * server's (buildPool in server/src/randomizer.ts); a test checks that the two agree.
 */

export interface GameFilters {
  tags: number[];
  tagMode: "any" | "all";
  maxHours?: number;
  /** With maxHours: keep games with no known time. */
  unknownTime: boolean;
  coop?: "any" | "online" | "local" | "lan";
  players?: number;
  deck?: "verified" | "playable";
}

export interface Filterable {
  tags: number[];
  time: { seconds: number } | null;
  coop: { types: string[]; onlineMax: number | null; localMax: number | null } | null;
  /** Steam Deck rating: 3 Verified, 2 Playable. */
  deck: number | null;
}

export function matchesCoop(g: Filterable, f: GameFilters): boolean {
  if (!f.coop) return true;
  if (!g.coop || (f.coop !== "any" && !g.coop.types.includes(f.coop))) return false;
  if (!f.players || f.players <= 2) return true;
  const counts = f.coop === "online" ? [g.coop.onlineMax] : f.coop === "local" ? [g.coop.localMax] : [g.coop.onlineMax, g.coop.localMax];
  return Math.max(...counts.map((n) => n ?? 0)) >= f.players;
}

export function matchesDeck(g: Filterable, f: GameFilters): boolean {
  if (!f.deck) return true;
  return g.deck === 3 || (f.deck === "playable" && g.deck === 2);
}

export function matchesTime(g: Filterable, f: GameFilters): boolean {
  if (!f.maxHours) return true;
  return g.time ? g.time.seconds <= f.maxHours * 3600 : f.unknownTime;
}

export function matchesTags(g: Filterable, f: GameFilters): boolean {
  if (!f.tags.length) return true;
  return f.tagMode === "all" ? f.tags.every((t) => g.tags.includes(t)) : f.tags.some((t) => g.tags.includes(t));
}
