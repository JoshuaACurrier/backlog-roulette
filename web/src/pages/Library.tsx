import { useEffect, useMemo, useState } from "react";
import { formatDate, formatPlaytime, getJson, imageUrl, isPlayable, type Library, type LibraryGame } from "../api";
import { Link, useQueryState } from "../router";
import { SetupNotices } from "../SetupNotices";

/** Fetched once per visit, so going back from a game page is instant. */
let cached: Promise<Library> | null = null;
export function loadLibrary(refresh = false): Promise<Library> {
  if (!cached || refresh) {
    cached = getJson<Library>("/api/library");
    cached.catch(() => (cached = null));
  }
  return cached;
}

type SortKey = "name" | "playtime" | "lastPlayed" | "release";
const SORTS: { key: SortKey; label: string; defaultDir: "asc" | "desc" }[] = [
  { key: "name", label: "Name", defaultDir: "asc" },
  { key: "playtime", label: "Playtime", defaultDir: "desc" },
  { key: "lastPlayed", label: "Last played", defaultDir: "desc" },
  { key: "release", label: "Release date", defaultDir: "desc" },
];

const DEFAULTS = { q: "", view: "grid", sort: "name", dir: "", col: "", tag: "", played: "all", hidden: "0", types: "games" };

function compare(a: LibraryGame, b: LibraryGame, key: SortKey): number {
  switch (key) {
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
  const [f, setF] = useQueryState(DEFAULTS);

  useEffect(() => {
    loadLibrary().then(setLibrary, (e: Error) => setError(e.message));
  }, []);

  const sortKey = (SORTS.some((s) => s.key === f.sort) ? f.sort : "name") as SortKey;
  const dir = f.dir || SORTS.find((s) => s.key === sortKey)!.defaultDir;

  const hiddenSet = useMemo(
    () => new Set(library?.collections.find((c) => c.id === "hidden")?.members ?? []),
    [library],
  );
  const collection = library?.collections.find((c) => c.id === f.col);

  // Everything but the tag filter, so the tag list can show counts for the current view.
  const base = useMemo(() => {
    if (!library) return [];
    const q = f.q.trim().toLowerCase();
    const members = collection?.members ? new Set(collection.members) : null;
    return library.games.filter(
      (g) =>
        (f.types === "all" || isPlayable(g)) &&
        (f.hidden === "1" || f.col === "hidden" || !hiddenSet.has(g.appid)) &&
        (f.played === "all" || (f.played === "unplayed" ? g.playtime === 0 : g.playtime > 0)) &&
        (!q || g.name.toLowerCase().includes(q)) &&
        (!members || members.has(g.appid)),
    );
  }, [library, f.q, f.types, f.hidden, f.played, f.col, collection, hiddenSet]);

  const tagCounts = useMemo(() => {
    const counts = new Map<number, number>();
    for (const g of base) for (const t of g.tags) counts.set(t, (counts.get(t) ?? 0) + 1);
    return [...counts]
      .filter(([id]) => library?.tags[id])
      .sort((a, b) => b[1] - a[1] || library!.tags[a[0]].localeCompare(library!.tags[b[0]]));
  }, [base, library]);

  const games = useMemo(() => {
    const tag = Number(f.tag);
    const list = f.tag ? base.filter((g) => g.tags.includes(tag)) : [...base];
    list.sort((a, b) => {
      const c = compare(a, b, sortKey);
      return (dir === "asc" ? c : -c) || a.name.localeCompare(b.name);
    });
    return list;
  }, [base, f.tag, sortKey, dir]);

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

  const toggleSort = (key: SortKey) => {
    if (key === sortKey) setF({ dir: dir === "asc" ? "desc" : "asc" });
    else setF({ sort: key, dir: "" });
  };
  const filtered = f.q || f.col || f.tag || f.played !== "all" || f.hidden === "1" || f.types === "all";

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
        <select value={f.tag} onChange={(e) => setF({ tag: e.target.value })} aria-label="Tag">
          <option value="">All tags</option>
          {f.tag && !tagCounts.some(([id]) => String(id) === f.tag) && <option value={f.tag}>{library.tags[f.tag] ?? f.tag} (0)</option>}
          {tagCounts.map(([id, n]) => (
            <option key={id} value={id}>
              {library.tags[id]} ({n})
            </option>
          ))}
        </select>
        <select value={f.played} onChange={(e) => setF({ played: e.target.value })} aria-label="Played">
          <option value="all">Played or not</option>
          <option value="unplayed">Never played</option>
          <option value="played">Played</option>
        </select>
        <select value={sortKey} onChange={(e) => setF({ sort: e.target.value, dir: "" })} aria-label="Sort">
          {SORTS.map((s) => (
            <option key={s.key} value={s.key}>
              Sort: {s.label}
            </option>
          ))}
        </select>
        <button className="secondary" onClick={() => setF({ dir: dir === "asc" ? "desc" : "asc" })} title="Sort direction">
          {dir === "asc" ? "↑" : "↓"}
        </button>
        <div className="segmented" role="group" aria-label="View">
          <button className={f.view === "grid" ? "on" : ""} onClick={() => setF({ view: "grid" })}>
            Grid
          </button>
          <button className={f.view === "table" ? "on" : ""} onClick={() => setF({ view: "table" })}>
            Table
          </button>
        </div>
      </div>
      <div className="toolbar small">
        <label>
          <input type="checkbox" checked={f.hidden === "1"} onChange={(e) => setF({ hidden: e.target.checked ? "1" : "0" })} /> Include
          hidden ({hiddenSet.size.toLocaleString()})
        </label>
        <label>
          <input type="checkbox" checked={f.types === "all"} onChange={(e) => setF({ types: e.target.checked ? "all" : "games" })} /> Include
          DLC, software, demos
        </label>
        <span className="muted">
          {games.length.toLocaleString()} {games.length === 1 ? "game" : "games"}
        </span>
        {filtered && (
          <button className="link" onClick={() => setF({ ...DEFAULTS, view: f.view, sort: f.sort, dir: f.dir })}>
            Clear filters
          </button>
        )}
      </div>

      {f.view === "table" ? (
        <GameTable games={games} tags={library.tags} sortKey={sortKey} dir={dir} onSort={toggleSort} />
      ) : (
        <div className="grid">
          {games.map((g) => (
            <GameCard key={g.appid} game={g} />
          ))}
        </div>
      )}
    </div>
  );
}

function GameCard({ game }: { game: LibraryGame }) {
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
      {game.playtime === 0 && <span className="badge">unplayed</span>}
    </Link>
  );
}

function GameTable(props: {
  games: LibraryGame[];
  tags: Record<string, string>;
  sortKey: SortKey;
  dir: string;
  onSort: (k: SortKey) => void;
}) {
  const head = (key: SortKey, label: string) => (
    <th onClick={() => props.onSort(key)} className="sortable" aria-sort={props.sortKey === key ? (props.dir === "asc" ? "ascending" : "descending") : "none"}>
      {label} {props.sortKey === key ? (props.dir === "asc" ? "↑" : "↓") : ""}
    </th>
  );
  return (
    <table className="games">
      <thead>
        <tr>
          {head("name", "Name")}
          {head("playtime", "Playtime")}
          {head("lastPlayed", "Last played")}
          {head("release", "Released")}
          <th>Tags</th>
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
            <td>{formatDate(g.lastPlayed)}</td>
            <td>{g.release ? new Date(g.release * 1000).getFullYear() : "—"}</td>
            <td className="muted">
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
