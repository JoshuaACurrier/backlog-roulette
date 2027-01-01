import { useEffect, useMemo, useState } from "react";
import { formatDate, formatPlaytime, getJson, imageUrl, isPlayable, type Library, type LibraryGame, type PoolInfo } from "../api";
import {
  ActiveFilters,
  CoopSelects,
  deckLabel,
  DeckSelect,
  FiltersButton,
  MoreFilters,
  NoTimeLine,
  readFilters,
  tagChips,
  TimeSelect,
  usePref,
  useRememberedQuery,
  type Chip,
} from "../filters";
import { COOP_LABELS, FEW_SUBMISSIONS, formatHours } from "../facts";
import { matchesCoop, matchesDeck, matchesTags, matchesTime } from "../matching";
import { Link } from "../router";
import { SetupNotices } from "../SetupNotices";
import { canEdit, session } from "../session";

/** Fetched once per visit, so going back from a game page is instant. */
let cached: { who: string; p: Promise<Library> } | null = null;
export function loadLibrary(refresh = false): Promise<Library> {
  const who = session().person.username;
  if (!cached || cached.who !== who || refresh) {
    const p = getJson<Library>("/api/library");
    cached = { who, p };
    p.catch(() => (cached = null));
  }
  return cached.p;
}

type SortKey = "name" | "playtime" | "lastPlayed" | "release" | "time" | "reviews";
/** up and down: what comes first, ascending and descending. */
const SORTS: { key: SortKey; label: string; defaultDir: "asc" | "desc"; up: string; down: string }[] = [
  { key: "name", label: "Name", defaultDir: "asc", up: "A to Z", down: "Z to A" },
  { key: "playtime", label: "Playtime", defaultDir: "desc", up: "Least first", down: "Most first" },
  { key: "time", label: "Time to beat", defaultDir: "asc", up: "Shortest first", down: "Longest first" },
  { key: "reviews", label: "User reviews", defaultDir: "desc", up: "Worst first", down: "Best first" },
  { key: "lastPlayed", label: "Last played", defaultDir: "desc", up: "Longest ago first", down: "Latest first" },
  { key: "release", label: "Release date", defaultDir: "desc", up: "Oldest first", down: "Newest first" },
];

const DEFAULTS = {
  q: "", view: "grid", sort: "name", dir: "", col: "", tags: "", mode: "any", played: "all", hidden: "0", types: "games",
  hours: "", notime: "0", coop: "", players: "", deck: "",
};
/** Everything but the search text. The view and sort also hold when a link brings its own filters. */
const REMEMBER = {
  key: "br.library",
  names: Object.keys(DEFAULTS).filter((k) => k !== "q"),
  always: [["view"], ["sort", "dir"]],
};
const MORE_KEY = "br.libraryFiltersOpen";

/**
 * The reviews sort key: percent positive, pulled toward 50 when there are few reviews, so
 * three happy reviews don't beat 98% of 400,000. (The formula SteamDB describes for its ratings.)
 */
function reviewScore(r: NonNullable<LibraryGame["reviews"]>): number {
  return r.percent - (r.percent - 50) * 2 ** -Math.log10(r.count + 1);
}

/** Games without the value sorted by, which go last in either direction. */
const lacks = (g: LibraryGame, key: SortKey) => (key === "time" || key === "reviews") && !g[key];

const timeText = (t: NonNullable<LibraryGame["time"]>) => `${t.submissions < FEW_SUBMISSIONS ? "~" : ""}${formatHours(t.seconds)}`;
const timeTitle = (t: NonNullable<LibraryGame["time"]>) =>
  `${t.submissions < FEW_SUBMISSIONS ? "Rough estimate: " : ""}${t.submissions.toLocaleString()} ${t.submissions === 1 ? "submission" : "submissions"} on IGDB`;
const reviewsTitle = (r: NonNullable<LibraryGame["reviews"]>) => `${r.label ? `${r.label}, ` : ""}${r.count.toLocaleString()} reviews`;

function compare(a: LibraryGame, b: LibraryGame, key: SortKey): number {
  switch (key) {
    case "time":
      return (a.time?.seconds ?? 0) - (b.time?.seconds ?? 0);
    case "reviews":
      return (a.reviews ? reviewScore(a.reviews) : 0) - (b.reviews ? reviewScore(b.reviews) : 0);
    case "name":
      return a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true });
    case "playtime":
      return a.playtime - b.playtime;
    case "lastPlayed":
      return (a.lastPlayed ?? 0) - (b.lastPlayed ?? 0);
    case "release":
      return (a.release ?? 0) - (b.release ?? 0);
  }
}

export function LibraryPage() {
  const [library, setLibrary] = useState<Library | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [f, setF] = useRememberedQuery(DEFAULTS, REMEMBER);
  const [showMore, setShowMore] = usePref(MORE_KEY, false);

  useEffect(() => {
    loadLibrary().then(setLibrary, (e: Error) => setError(e.message));
  }, []);

  const sortKey = (SORTS.some((s) => s.key === f.sort) ? f.sort : "name") as SortKey;
  const sort = SORTS.find((s) => s.key === sortKey)!;
  const dir = f.dir || sort.defaultDir;

  const hiddenSet = useMemo(
    () => new Set(library?.collections.find((c) => c.id === "hidden")?.members ?? []),
    [library],
  );
  const collection = library?.collections.find((c) => c.id === f.col);
  // A remembered collection may since have been deleted in Steam.
  useEffect(() => {
    if (library && f.col && !collection) setF({ col: "" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [library, f.col, collection]);

  // Everything but the tag filter, so the tag list can show counts for the current view.
  const { base, noTime } = useMemo(() => {
    if (!library) return { base: [], noTime: 0 };
    const shared = readFilters(f);
    const q = f.q.trim().toLowerCase();
    const members = collection?.members ? new Set(collection.members) : null;
    const others = library.games.filter(
      (g) =>
        (f.types === "all" || isPlayable(g)) &&
        (f.hidden === "1" || f.col === "hidden" || !hiddenSet.has(g.appid)) &&
        (f.played === "all" || (f.played === "unplayed" ? g.playtime === 0 : g.playtime > 0)) &&
        (!q || g.name.toLowerCase().includes(q)) &&
        (!members || members.has(g.appid)) &&
        matchesCoop(g, shared) &&
        matchesDeck(g, shared),
    );
    return {
      base: others.filter((g) => matchesTime(g, shared)),
      noTime: shared.maxHours ? others.filter((g) => !g.time && matchesTags(g, shared)).length : 0,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [library, f.q, f.types, f.hidden, f.played, f.col, f.hours, f.notime, f.coop, f.players, f.deck, f.tags, f.mode, collection, hiddenSet]);

  const tagCounts = useMemo(() => {
    const counts = new Map<number, number>();
    for (const g of base) for (const t of g.tags) counts.set(t, (counts.get(t) ?? 0) + 1);
    return [...counts]
      .filter(([id]) => library?.tags[id])
      .sort((a, b) => b[1] - a[1] || library!.tags[a[0]].localeCompare(library!.tags[b[0]]));
  }, [base, library]);

  const games = useMemo(() => {
    const shared = readFilters(f);
    const list = base.filter((g) => matchesTags(g, shared));
    list.sort((a, b) => {
      const missing = Number(lacks(a, sortKey)) - Number(lacks(b, sortKey));
      if (missing) return missing;
      const c = compare(a, b, sortKey);
      return (dir === "asc" ? c : -c) || a.name.localeCompare(b.name);
    });
    return list;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [base, f.tags, f.mode, sortKey, dir]);

  if (error) {
    return (
      <>
        <SetupNotices where="library" />
        <p className="bad">Couldn't load the library: {error}</p>
      </>
    );
  }
  if (!library) return <p className="muted">Loading the library…</p>;
  if (!library.games.length) {
    return (
      <>
        <SetupNotices where="library" />
        <p className="muted">The library is empty for now.</p>
      </>
    );
  }

  /** Without IGDB there is nothing to show or sort by. */
  const hasTimes = library.games.some((g) => g.time);
  const toggleSort = (key: SortKey) => {
    if (key === sortKey) setF({ dir: dir === "asc" ? "desc" : "asc" });
    else setF({ sort: key, dir: "" });
  };
  const shared = readFilters(f);
  const chips: Chip[] = [
    ...(shared.maxHours ? [{ key: "hours", label: `Up to ${shared.maxHours} hours`, remove: () => setF({ hours: "", notime: "0" }) }] : []),
    ...(shared.coop
      ? [
          {
            key: "coop",
            label: `${COOP_LABELS[shared.coop]}${shared.players ? ` for ${shared.players}+` : ""}`,
            remove: () => setF({ coop: "", players: "" }),
          },
        ]
      : []),
    ...(shared.deck ? [{ key: "deck", label: deckLabel(shared.deck), remove: () => setF({ deck: "" }) }] : []),
    ...(f.hidden === "1" ? [{ key: "hidden", label: "Hidden included", remove: () => setF({ hidden: "0" }) }] : []),
    ...(f.types === "all" ? [{ key: "types", label: "DLC, software and demos included", remove: () => setF({ types: "games" }) }] : []),
    ...tagChips(f, setF, (id) => library.tags[id]),
  ];
  const filtered = chips.length > 0 || !!f.q || !!f.col || f.played !== "all";

  return (
    <div className="library">
      <SetupNotices where="library" />
      <div className="toolbar">
        <input
          type="search"
          placeholder={`Search ${library.games.length.toLocaleString()} games`}
          value={f.q}
          onChange={(e) => setF({ q: e.target.value })}
          aria-label="Search"
        />
        <select value={f.col} onChange={(e) => setF({ col: e.target.value })} aria-label="Collection">
          <option value="">All collections</option>
          {library.collections.map((c) => (
            <option key={c.id} value={c.id} disabled={!c.members}>
              {c.name} ({c.members ? c.members.length : "?"})
            </option>
          ))}
        </select>
        <select value={f.played} onChange={(e) => setF({ played: e.target.value })} aria-label="Played">
          <option value="all">Played or not</option>
          <option value="unplayed">Never played</option>
          <option value="played">Played</option>
        </select>
        <select value={sortKey} onChange={(e) => setF({ sort: e.target.value, dir: "" })} aria-label="Sort">
          {SORTS.filter((s) => s.key !== "time" || hasTimes || sortKey === "time").map((s) => (
            <option key={s.key} value={s.key}>
              Sort: {s.label}
            </option>
          ))}
        </select>
        <button className="secondary" onClick={() => setF({ dir: dir === "asc" ? "desc" : "asc" })} title="Reverse the order">
          {dir === "asc" ? `↑ ${sort.up}` : `↓ ${sort.down}`}
        </button>
        <div className="segmented" role="group" aria-label="View">
          <button className={f.view === "grid" ? "on" : ""} onClick={() => setF({ view: "grid" })}>
            Grid
          </button>
          <button className={f.view === "table" ? "on" : ""} onClick={() => setF({ view: "table" })}>
            Table
          </button>
        </div>
        <FiltersButton open={showMore} setOpen={setShowMore} count={chips.length} />
      </div>
      {showMore && (
        <MoreFilters q={f} setQ={setF} tags={tagCounts.map(([id, count]) => ({ id, name: library.tags[id], count }))}>
          {(hasTimes || shared.maxHours) && <TimeSelect q={f} setQ={setF} />}
          <CoopSelects q={f} setQ={setF} counts={hasTimes} />
          <DeckSelect value={shared.deck ?? ""} onChange={(deck) => setF({ deck })} />
          {canEdit() && <label>
            <input type="checkbox" checked={f.hidden === "1"} onChange={(e) => setF({ hidden: e.target.checked ? "1" : "0" })} /> Include hidden (
            {hiddenSet.size.toLocaleString()})
          </label>}
          <label>
            <input type="checkbox" checked={f.types === "all"} onChange={(e) => setF({ types: e.target.checked ? "all" : "games" })} /> Include DLC,
            software, demos
          </label>
        </MoreFilters>
      )}
      <NoTimeLine q={f} setQ={setF} count={noTime} />
      {filtered && <ActiveFilters q={f} setQ={setF} chips={chips} onClear={() => setF({ ...DEFAULTS, view: f.view, sort: f.sort, dir: f.dir })} />}
      <div className="toolbar small library-count">
        <span className="muted">
          {games.length.toLocaleString()} {games.length === 1 ? "game" : "games"}
        </span>
        {canEdit() && <SpinFromThese f={f} />}
      </div>

      {f.view === "table" ? (
        <GameTable games={games} tags={library.tags} hasTimes={hasTimes} sortKey={sortKey} dir={dir} onSort={toggleSort} />
      ) : (
        <div className="grid">
          {games.map((g) => (
            <GameCard key={g.appid} game={g} sortKey={sortKey} />
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * Takes the library's filters to the Spin page, with the number of games that leaves in the
 * pool: spins skip played, finished and ruled-out games, so it's usually fewer than shown.
 * Not offered where a spin can't follow: a text search, played games, or Hidden itself.
 */
function SpinFromThese({ f }: { f: Record<string, string> }) {
  const possible = !f.q.trim() && f.played !== "played" && f.col !== "hidden";
  const shared = readFilters(f);
  // Exclude VR is the Spin page's own setting, and still applies there.
  const vr = localStorage.getItem("br.excludeVr") === "1";
  const pool = new URLSearchParams({
    ...(shared.tags.length ? { tags: shared.tags.join(","), tagMode: shared.tagMode } : {}),
    ...(f.col ? { collection: f.col } : {}),
    ...(f.hidden === "1" ? { includeHidden: "1" } : {}),
    ...(vr ? { excludeVr: "1" } : {}),
    ...(shared.deck ? { deck: shared.deck } : {}),
    ...(shared.maxHours ? { maxHours: String(shared.maxHours), ...(shared.unknownTime ? { unknownTime: "1" } : {}) } : {}),
    ...(shared.coop ? { coop: shared.coop, ...(shared.players ? { players: String(shared.players) } : {}) } : {}),
  }).toString();
  const [found, setFound] = useState<{ pool: string; count: number } | null>(null);
  useEffect(() => {
    if (!possible) return;
    let current = true;
    getJson<PoolInfo>(`/api/pool?${pool}`).then(
      (p) => current && setFound({ pool, count: p.count }),
      () => current && setFound(null),
    );
    return () => void (current = false);
  }, [pool, possible]);
  if (!possible || found?.pool !== pool) return null;
  if (!found.count) return <span className="muted">None of these can come up in a spin</span>;

  // deck is always given, so the Spin page doesn't add its remembered one.
  const to = new URLSearchParams({ deck: shared.deck ?? "" });
  for (const k of ["col", "tags", "mode", "hidden", "hours", "notime", "coop", "players"]) if (f[k] && f[k] !== DEFAULTS[k as keyof typeof DEFAULTS]) to.set(k, f[k]);
  return (
    <Link className="secondary" to={`/spin?${to}`} title="Spins skip games you've played, finished or ruled out">
      Spin from these ({found.count.toLocaleString()} in the pool)
    </Link>
  );
}

function GameCard({ game, sortKey }: { game: LibraryGame; sortKey: SortKey }) {
  const [broken, setBroken] = useState(false);
  const src = imageUrl(game.appid, "capsule", game.img.capsule);
  return (
    <Link to={`/game/${game.appid}`} className="card-game" title={game.name}>
      {src && !broken ? (
        <img src={src} alt="" loading="lazy" decoding="async" onError={() => setBroken(true)} />
      ) : (
        <div className="placeholder">{game.name}</div>
      )}
      <span className="name">{game.name}</span>
      {sortKey === "time" && (
        <span className="stat" title={game.time ? timeTitle(game.time) : undefined}>
          {game.time ? timeText(game.time) : "No time"}
        </span>
      )}
      {sortKey === "reviews" && (
        <span className="stat" title={game.reviews ? reviewsTitle(game.reviews) : undefined}>
          {game.reviews ? `${game.reviews.percent}% of ${game.reviews.count.toLocaleString()}` : "No reviews"}
        </span>
      )}
      {game.playtime === 0 && <span className="badge">unplayed</span>}
    </Link>
  );
}

function GameTable(props: {
  games: LibraryGame[];
  tags: Record<string, string>;
  hasTimes: boolean;
  sortKey: SortKey;
  dir: string;
  onSort: (k: SortKey) => void;
}) {
  const head = (key: SortKey, label: string, className = "") => (
    <th onClick={() => props.onSort(key)} className={`sortable ${className}`} aria-sort={props.sortKey === key ? (props.dir === "asc" ? "ascending" : "descending") : "none"}>
      {label} {props.sortKey === key ? (props.dir === "asc" ? "↑" : "↓") : ""}
    </th>
  );
  return (
    <table className="games">
      <thead>
        <tr>
          {head("name", "Name")}
          {head("playtime", "Playtime")}
          {props.hasTimes && head("time", "Time to beat")}
          {head("reviews", "Reviews")}
          {head("lastPlayed", "Last played", "wide")}
          {head("release", "Released", "wide")}
          <th className="wide">Tags</th>
        </tr>
      </thead>
      <tbody>
        {props.games.map((g) => (
          <tr key={g.appid}>
            <td>
              <Link to={`/game/${g.appid}`}>{g.name}</Link>
              {g.type && g.type !== "game" && <span className="muted"> · {g.type}</span>}
            </td>
            <td className="num">{formatPlaytime(g.playtime)}</td>
            {props.hasTimes && (
              <td className="num" title={g.time ? timeTitle(g.time) : undefined}>
                {g.time ? timeText(g.time) : "—"}
              </td>
            )}
            <td className="num" title={g.reviews ? reviewsTitle(g.reviews) : undefined}>
              {g.reviews ? (
                <>
                  {g.reviews.percent}% <span className="muted wide">({g.reviews.count.toLocaleString()})</span>
                </>
              ) : (
                "—"
              )}
            </td>
            <td className="num wide">{formatDate(g.lastPlayed)}</td>
            <td className="wide">{g.release ? new Date(g.release * 1000).getFullYear() : "—"}</td>
            <td className="muted wide">
              {g.tags
                .slice(0, 3)
                .map((t) => props.tags[t])
                .filter(Boolean)
                .join(", ")}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
