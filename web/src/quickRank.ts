/**
 * This-or-that ranking: places a game into the ranked list by binary search, one
 * "which is better?" question at a time (about 7 for 100 ranked games). The ranked list
 * runs best first, S to F, in tier order. When the spot falls between two tiers, or past
 * either end, the last question is which of the possible tiers it belongs in.
 *
 * No imports, so the server's tests can cover it.
 */

export interface Search {
  /** The game goes somewhere in [lo, hi] of the ranked list. */
  lo: number;
  hi: number;
  /** Earlier [lo, hi] pairs, for Back. */
  steps: [number, number][];
}

export const startSearch = (rankedCount: number): Search => ({ lo: 0, hi: rankedCount, steps: [] });

/** The index of the ranked game to compare against next, or null when the spot is found. */
export const probe = (s: Search): number | null => (s.lo < s.hi ? Math.floor((s.lo + s.hi) / 2) : null);

export function answer(s: Search, newIsBetter: boolean): Search {
  const mid = probe(s);
  if (mid === null) return s;
  return {
    lo: newIsBetter ? s.lo : mid + 1,
    hi: newIsBetter ? mid : s.hi,
    steps: [...s.steps, [s.lo, s.hi]],
  };
}

export function undo(s: Search): Search {
  const last = s.steps[s.steps.length - 1];
  return last ? { lo: last[0], hi: last[1], steps: s.steps.slice(0, -1) } : s;
}

/** Questions still to ask, at most. */
export const questionsLeft = (s: Search): number => (s.lo >= s.hi ? 0 : Math.ceil(Math.log2(s.hi - s.lo + 1)));

/**
 * The tiers a game placed at index `at` could belong to, best first: from the tier of the
 * game above it to the tier of the game below (the top and bottom tiers past the ends).
 * One choice means no question is needed.
 */
export function tierChoices(rankedTiers: string[], at: number, tiers: string[]): string[] {
  if (!rankedTiers.length) return tiers;
  const up = at > 0 ? rankedTiers[at - 1] : tiers[0];
  const down = at < rankedTiers.length ? rankedTiers[at] : tiers[tiers.length - 1];
  return tiers.slice(tiers.indexOf(up), tiers.indexOf(down) + 1);
}

/** Where in its tier: before the next ranked game if that one shares the tier, else at the tier's end (null). */
export function placeBefore(ranked: number[], rankedTiers: string[], at: number, tier: string): number | null {
  return at < ranked.length && rankedTiers[at] === tier ? ranked[at] : null;
}
