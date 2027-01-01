import type { Me } from "./api";

/**
 * Who's signed in and whose page is open. Set by App before any page renders; pages are
 * remounted when it changes, so they can read it like a constant.
 */
export interface Session {
  me: Me;
  /** The page being looked at. */
  person: { username: string; name: string };
  /** It's the visitor's own page. */
  own: boolean;
  /** The visitor may spin, rank and change settings here: their own page, or they're the admin. */
  canEdit: boolean;
}

let current: Session | null = null;

export const setSession = (s: Session | null) => void (current = s);
export const session = (): Session => {
  if (!current) throw new Error("No page is open");
  return current;
};
export const canEdit = () => session().canEdit;
/** Whether anyone else can look at these pages. */
export const hasFriends = () => session().me.people.length > 1;

/**
 * An API path for the open page: /api/tiers becomes /api/u/<username>/tiers. Paths that
 * aren't about one person stay as they are.
 */
export function apiPath(path: string): string {
  if (!current || !path.startsWith("/api/") || /^\/api\/(me|admin|health|img|u)\b/.test(path)) return path;
  return `/api/u/${current.person.username}${path.slice("/api".length)}`;
}

/** Where to remember something about the open page: filters for one library make no sense in another. */
export const pageKey = (key: string) => (!current || current.own ? key : `${key}:${current.person.username}`);
