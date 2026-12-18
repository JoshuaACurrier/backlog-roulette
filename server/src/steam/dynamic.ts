/**
 * Evaluates Steam dynamic collections on the server.
 *
 * A dynamic collection's filterSpec (format version 2) holds 9 filterGroups, each
 * { rgOptions: number[], bAcceptUnion: boolean }, plus strSearchText. Groups with no
 * options don't filter. A game is in the collection when it passes every non-empty group
 * (and the search text), or is listed in `added`; games in `removed` are always out.
 *
 * Group meanings seen so far (docs/DESIGN.md):
 *   1: play state      (4 = unplayed)
 *   2: features        (the Steam client's own IDs; mapped to store category IDs below)
 *   4: store tag IDs
 * Anything else makes the collection "not evaluable" rather than guessed.
 */

export interface AppFacts {
  appid: number;
  name: string;
  playtimeMinutes: number;
  tagIds: number[];
  categoryIds: number[];
}

/**
 * Steam client feature-filter IDs -> store category IDs. A game matches the feature when it
 * has any of the listed categories.
 *
 * UNCONFIRMED: derived from collection names and store category names, not from Valve.
 * Check each against the counts the Steam client shows (see docs/PLAN.md, M1).
 */
export const CLIENT_FEATURE_CATEGORIES: Record<number, number[]> = {
  3: [31, 53, 54], // VR: "VR Support" (legacy), "VR Supported", "VR Only"
  5: [30, 51], // Steam Workshop (both IDs appear in store data)
  7: [2], // Single-player
  8: [1, 49, 36, 37, 47, 27], // Multi-player: "Multi-player", "PvP", online/shared/LAN PvP, cross-platform
  9: [9, 38, 39, 48], // Co-op: "Co-op", online, shared/split screen, LAN
};

const PLAY_STATE_UNPLAYED = 4;

interface FilterGroup {
  rgOptions?: unknown;
  bAcceptUnion?: unknown;
}

export type CompiledFilter =
  | { evaluable: true; matches: (app: AppFacts) => boolean }
  | { evaluable: false; reason: string };

function numbers(value: unknown): number[] {
  return Array.isArray(value) ? value.filter((n): n is number => Number.isInteger(n)) : [];
}

/** Combines per-option tests for one group: any of them, or all of them. */
function combine(tests: ((app: AppFacts) => boolean)[], union: boolean): (app: AppFacts) => boolean {
  return union ? (app) => tests.some((t) => t(app)) : (app) => tests.every((t) => t(app));
}

export function compileFilter(filterSpec: unknown): CompiledFilter {
  if (!filterSpec || typeof filterSpec !== "object") return { evaluable: false, reason: "no filter" };
  const spec = filterSpec as { filterGroups?: unknown; strSearchText?: unknown };
  const groups = Array.isArray(spec.filterGroups) ? (spec.filterGroups as FilterGroup[]) : [];
  const parts: ((app: AppFacts) => boolean)[] = [];

  for (const [index, group] of groups.entries()) {
    const options = numbers(group?.rgOptions);
    if (!options.length) continue;
    const union = group?.bAcceptUnion === true;
    let tests: ((app: AppFacts) => boolean)[];
    switch (index) {
      case 1: {
        const unknown = options.filter((o) => o !== PLAY_STATE_UNPLAYED);
        if (unknown.length) return { evaluable: false, reason: `unknown play state ${unknown.join(", ")}` };
        tests = [(app) => app.playtimeMinutes === 0];
        break;
      }
      case 2: {
        const unknown = options.filter((o) => !CLIENT_FEATURE_CATEGORIES[o]);
        if (unknown.length) return { evaluable: false, reason: `unknown feature ${unknown.join(", ")}` };
        tests = options.map((o) => {
          const cats = CLIENT_FEATURE_CATEGORIES[o];
          return (app: AppFacts) => cats.some((c) => app.categoryIds.includes(c));
        });
        break;
      }
      case 4:
        tests = options.map((tag) => (app: AppFacts) => app.tagIds.includes(tag));
        break;
      default:
        return { evaluable: false, reason: `unknown filter group ${index}` };
    }
    parts.push(combine(tests, union));
  }

  const search = typeof spec.strSearchText === "string" ? spec.strSearchText.trim().toLowerCase() : "";
  if (search) parts.push((app) => app.name.toLowerCase().includes(search));

  return { evaluable: true, matches: (app) => parts.every((p) => p(app)) };
}

/**
 * The owned games in a dynamic collection: the filter's matches plus `added`, minus
 * `removed`. Returns null when the filter can't be evaluated.
 */
export function evaluateDynamic(
  filterSpec: unknown,
  added: number[],
  removed: number[],
  apps: AppFacts[],
): { members: Set<number> } | { members: null; reason: string } {
  const filter = compileFilter(filterSpec);
  if (!filter.evaluable) return { members: null, reason: filter.reason };
  const out = new Set<number>();
  const removedSet = new Set(removed);
  const owned = new Set(apps.map((a) => a.appid));
  for (const app of apps) if (filter.matches(app)) out.add(app.appid);
  for (const id of added) if (owned.has(id)) out.add(id);
  for (const id of removedSet) out.delete(id);
  return { members: out };
}
