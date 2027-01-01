import { useEffect, useState, type ReactNode } from "react";
import type { CoopType, DeckFilter } from "./api";
import { COOP_LABELS } from "./facts";
import { prefOn } from "./fx";
import type { GameFilters } from "./matching";
import { useQueryState } from "./router";
import { pageKey } from "./session";

/** The filter controls the Library and Spin pages share. */

type Query = Record<string, string>;
type SetQuery = (patch: Query) => void;

const HOURS = [2, 5, 10, 20, 40];
/** Two is what co-op means, so the choice starts at three. */
const PLAYERS = [3, 4, 6, 8];

export function usePref(key: string, fallback = true): [boolean, (on: boolean) => void] {
  const [on, setOn] = useState(() => (localStorage.getItem(key) === null ? fallback : prefOn(key)));
  return [
    on,
    (v: boolean) => {
      localStorage.setItem(key, v ? "1" : "0");
      setOn(v);
    },
  ];
}

export interface Remember {
  /** localStorage key. */
  key: string;
  names: readonly string[];
  /**
   * Groups restored even when the address has other filters, unless it sets one of the
   * group: how the page looks, rather than what it shows.
   */
  always?: readonly (readonly string[])[];
}

function readSaved({ key, names }: Remember, defaults: Query): Query {
  try {
    const raw = JSON.parse(localStorage.getItem(pageKey(key)) ?? "{}") as Record<string, unknown>;
    return Object.fromEntries(names.filter((k) => typeof raw[k] === "string" && raw[k] !== defaults[k]).map((k) => [k, raw[k] as string]));
  } catch {
    return {};
  }
}

/**
 * Query state that comes back when the page is opened without any, such as from the menu.
 * It's saved only when changed on the page, so following a link that carries its own
 * filters doesn't replace the remembered ones. `remember` must be a constant.
 */
export function useRememberedQuery(defaults: Query, remember: Remember): [Query, SetQuery] {
  const [q, setQuery] = useQueryState(defaults);
  const set: SetQuery = (patch) => {
    if (remember.names.some((k) => k in patch)) {
      const next = { ...q, ...patch };
      localStorage.setItem(pageKey(remember.key), JSON.stringify(Object.fromEntries(remember.names.map((k) => [k, next[k]]))));
    }
    setQuery(patch);
  };
  const { search } = window.location;
  useEffect(() => {
    const saved = readSaved(remember, defaults);
    let patch = saved;
    if (search) {
      const given = new URLSearchParams(search);
      const names = (remember.always ?? []).filter((group) => !group.some((k) => given.has(k))).flat();
      patch = Object.fromEntries(names.filter((k) => k in saved).map((k) => [k, saved[k]]));
    }
    if (Object.keys(patch).length) setQuery(patch);
    // defaults only matter for their remembered names, which don't change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search, setQuery, remember]);
  return [q, set];
}

/** The shared filters, read from the query. */
export function readFilters(q: Query): GameFilters {
  return {
    tags: q.tags ? q.tags.split(",").map(Number).filter(Boolean) : [],
    tagMode: q.mode === "all" ? "all" : "any",
    maxHours: Number(q.hours) || undefined,
    unknownTime: q.notime === "1",
    coop: q.coop in COOP_LABELS ? (q.coop as CoopType | "any") : undefined,
    players: Number(q.players) || undefined,
    deck: q.deck === "verified" || q.deck === "playable" ? (q.deck as DeckFilter) : undefined,
  };
}

interface ControlProps {
  q: Query;
  setQ: SetQuery;
  disabled?: boolean;
}

export function TimeSelect({ q, setQ, disabled }: ControlProps) {
  return (
    <select
      value={q.hours}
      onChange={(e) => setQ({ hours: e.target.value })}
      aria-label="Time to beat"
      disabled={disabled}
      title="A normal playthrough, by IGDB's averages. Many games have no time yet."
    >
      <option value="">Any length</option>
      {HOURS.map((h) => (
        <option key={h} value={h}>
          Up to {h} hours
        </option>
      ))}
    </select>
  );
}

/** Kind of co-op, and once that's chosen, for how many. */
export function CoopSelects({ q, setQ, disabled, counts }: ControlProps & { counts: boolean }) {
  const coop = q.coop in COOP_LABELS ? q.coop : "";
  return (
    <>
      <select
        value={coop}
        onChange={(e) => setQ(e.target.value ? { coop: e.target.value } : { coop: "", players: "" })}
        aria-label="Co-op"
        disabled={disabled}
      >
        <option value="">Co-op or not</option>
        {Object.entries(COOP_LABELS).map(([id, label]) => (
          <option key={id} value={id}>
            {label}
          </option>
        ))}
      </select>
      {coop && (counts || q.players) && (
        <select
          value={q.players}
          onChange={(e) => setQ({ players: e.target.value })}
          aria-label="Co-op players"
          disabled={disabled}
          title="Games whose player count isn't known are left out when this is set."
        >
          <option value="">Any group size</option>
          {PLAYERS.map((n) => (
            <option key={n} value={n}>
              {n} or more players
            </option>
          ))}
        </select>
      )}
    </>
  );
}

export function DeckSelect({ value, onChange, disabled }: { value: string; onChange: (v: string) => void; disabled?: boolean }) {
  return (
    <select
      value={value}
      onChange={(e) => onChange(e.target.value)}
      aria-label="Steam Deck"
      disabled={disabled}
      title="Steam's Deck rating. Games Steam hasn't rated are left out when this is on."
    >
      <option value="">Any Steam Deck rating</option>
      <option value="verified">Deck Verified only</option>
      <option value="playable">Deck Verified or Playable</option>
    </select>
  );
}

export const deckLabel = (deck: DeckFilter) => (deck === "verified" ? "Deck Verified" : "Deck Verified or Playable");

/** With a time limit: how many games have no time, and whether to keep them. */
export function NoTimeLine({ q, setQ, disabled, count }: ControlProps & { count: number }) {
  if (!Number(q.hours) || !count) return null;
  const on = q.notime === "1";
  const it = count === 1 ? "it" : "them";
  return (
    <p className="muted small no-time">
      {on ? "Including " : ""}
      {count.toLocaleString()} {count === 1 ? "game" : "games"} {on ? "with" : count === 1 ? "has" : "have"} no known time ·{" "}
      <button className="text-button" onClick={() => setQ({ notime: on ? "0" : "1" })} disabled={disabled}>
        {on ? `leave ${it} out` : `include ${it}`}
      </button>
    </p>
  );
}

export function FiltersButton({ open, setOpen, count }: { open: boolean; setOpen: (v: boolean) => void; count: number }) {
  return (
    <button className="secondary filters-toggle" aria-expanded={open} aria-controls="more-filters" onClick={() => setOpen(!open)}>
      Filters{count > 0 && ` (${count})`} <span aria-hidden>{open ? "▴" : "▾"}</span>
    </button>
  );
}

export interface Chip {
  key: string;
  label: string;
  remove: () => void;
}

export function toggleTag(q: Query, setQ: SetQuery, id: number) {
  const { tags } = readFilters(q);
  setQ({ tags: (tags.includes(id) ? tags.filter((t) => t !== id) : [...tags, id]).join(",") });
}

export function tagChips(q: Query, setQ: SetQuery, name: (id: number) => string | undefined): Chip[] {
  return readFilters(q).tags.map((id) => ({ key: `tag-${id}`, label: name(id) ?? `Tag ${id}`, remove: () => toggleTag(q, setQ, id) }));
}

/** What's switched on inside the Filters section, so it's never out of sight. */
export function ActiveFilters({ q, setQ, disabled, chips, onClear }: ControlProps & { chips: Chip[]; onClear: () => void }) {
  const { tags, tagMode } = readFilters(q);
  return (
    <div className="chips active-filters" aria-label="Filters in use">
      {chips.map((c) => (
        <button key={c.key} className="chip on" onClick={c.remove} disabled={disabled} aria-label={`Remove ${c.label}`}>
          {c.label} ×
        </button>
      ))}
      {tags.length > 1 && (
        <div className="segmented small" role="group" aria-label="Tag match">
          {(["any", "all"] as const).map((m) => (
            <button key={m} className={tagMode === m ? "on" : ""} onClick={() => setQ({ mode: m })} disabled={disabled}>
              {m === "any" ? "Any of these tags" : "All of these tags"}
            </button>
          ))}
        </div>
      )}
      <button className="text-button small" onClick={onClear} disabled={disabled}>
        Clear all
      </button>
    </div>
  );
}

/** The Filters section: `children` are the page's own controls, above the tag picker. */
export function MoreFilters({ q, setQ, disabled, tags, children }: ControlProps & { tags: { id: number; name: string; count: number }[]; children: ReactNode }) {
  const [find, setFind] = useState("");
  const selected = new Set(readFilters(q).tags);
  const shown = tags
    .filter((t) => !selected.has(t.id) && (!find || t.name.toLowerCase().includes(find.toLowerCase())))
    .slice(0, find ? 60 : 24);
  return (
    <div className="more-filters" id="more-filters">
      <div className="spin-filters">{children}</div>
      <div className="tag-picker">
        <input type="search" placeholder="Find a tag" value={find} onChange={(e) => setFind(e.target.value)} aria-label="Find a tag" />
        <div className="chips">
          {shown.map((t) => (
            <button key={t.id} className="chip" onClick={() => toggleTag(q, setQ, t.id)} disabled={disabled}>
              {t.name} <span className="muted">{t.count}</span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
