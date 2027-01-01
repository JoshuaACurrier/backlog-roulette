import { useCallback, useEffect, useState, type AnchorHTMLAttributes, type MouseEvent } from "react";

/**
 * A small history-API router: the server answers every non-API path with index.html.
 * Paths are relative to the open person's page (/robin), unless `absolute`.
 */

let base = "";
export const setBase = (b: string) => void (base = b);

const listeners = new Set<() => void>();
const notify = () => listeners.forEach((l) => l());
window.addEventListener("popstate", notify);

export function navigate(to: string, opts: { replace?: boolean; absolute?: boolean } = {}): void {
  if (!opts.absolute) to = base + to;
  if (opts.replace) history.replaceState(null, "", to);
  else history.pushState(null, "", to);
  notify();
  if (!opts.replace) window.scrollTo(0, 0);
}

/** The current path (within the open page, and in full) and query, re-rendering on navigation. */
export function useLocation(): { path: string; fullPath: string; query: URLSearchParams } {
  const [, setTick] = useState(0);
  useEffect(() => {
    const l = () => setTick((t) => t + 1);
    listeners.add(l);
    return () => void listeners.delete(l);
  }, []);
  const full = location.pathname;
  const inside = base && (full.toLowerCase() === base || full.toLowerCase().startsWith(`${base}/`));
  return { path: inside ? full.slice(base.length) || "/" : full, fullPath: full, query: new URLSearchParams(location.search) };
}

/**
 * State kept in the URL's query string, so filters survive reloads, links and the back
 * button. Updates replace the history entry instead of adding one per keystroke.
 */
export function useQueryState(defaults: Record<string, string>) {
  const { query } = useLocation();
  const values: Record<string, string> = {};
  for (const [k, d] of Object.entries(defaults)) values[k] = query.get(k) ?? d;
  const set = useCallback(
    (patch: Record<string, string>) => {
      const q = new URLSearchParams(location.search);
      for (const [k, v] of Object.entries(patch)) {
        if (v === "" || v === defaults[k]) q.delete(k);
        else q.set(k, v);
      }
      const s = q.toString();
      navigate(`${location.pathname}${s ? `?${s}` : ""}`, { replace: true, absolute: true });
    },
    // defaults is a literal per call site; its contents don't change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );
  return [values, set] as const;
}

/** An <a> that navigates without a page load (ctrl/middle-click still open a new tab). */
export function Link({ to, absolute, onClick, ...rest }: AnchorHTMLAttributes<HTMLAnchorElement> & { to: string; absolute?: boolean }) {
  const handle = (e: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(e);
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    navigate(to, { absolute });
  };
  return <a href={absolute ? to : base + to} onClick={handle} {...rest} />;
}
