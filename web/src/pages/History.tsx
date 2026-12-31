import { useEffect, useState } from "react";
import { formatPlaytime, getJson, imageUrl, OUTCOME_LABELS, sendJson, type HistoryEntry } from "../api";
import { COOP_LABELS } from "../facts";
import { Link } from "../router";
import { loadLibrary } from "./Library";

function when(seconds: number): string {
  return new Date(seconds * 1000).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

interface Names {
  tags: Map<number, string>;
  collections: Map<string, string>;
}

function filterSummary(h: HistoryEntry, names: Names): string | null {
  const f = h.filters;
  if (!f) return null;
  const tagNames = names.tags;
  const parts: string[] = [];
  if (f.collection) parts.push(`from ${names.collections.get(f.collection) ?? "a collection"}`);
  if (f.tags?.length) parts.push(f.tags.map((t) => tagNames.get(t) ?? `tag ${t}`).join(f.tagMode === "all" ? " + " : " / "));
  if (f.includeHidden) parts.push("hidden included");
  if (f.excludeVr) parts.push("no VR");
  if (f.deck) parts.push(f.deck === "verified" ? "Deck Verified" : "Deck Verified or Playable");
  if (f.maxHours) parts.push(`up to ${f.maxHours} h${f.unknownTime ? " or unknown" : ""}`);
  if (f.coop) parts.push(`${COOP_LABELS[f.coop].toLowerCase().replace("lan", "LAN")}${f.players ? ` for ${f.players}+` : ""}`);
  if (f.shot) parts.push("another shot");
  if (f.taste) parts.push("taste-weighted");
  if (f.seed) parts.push(`seeded “${f.seed}”`);
  return parts.join(" · ") || null;
}

export function HistoryPage() {
  const [picks, setPicks] = useState<HistoryEntry[] | null>(null);
  const [more, setMore] = useState(true);
  const [names, setNames] = useState<Names>({ tags: new Map(), collections: new Map() });
  const [error, setError] = useState<string | null>(null);

  const load = (before?: number) =>
    getJson<{ picks: HistoryEntry[] }>(`/api/picks?limit=50${before ? `&before=${before}` : ""}`).then(
      (r) => {
        setPicks((p) => [...(before ? (p ?? []) : []), ...r.picks]);
        setMore(r.picks.length === 50);
      },
      (e: Error) => setError(e.message),
    );

  useEffect(() => {
    void load();
    loadLibrary().then(
      (l) =>
        setNames({
          tags: new Map(Object.entries(l.tags).map(([k, v]) => [Number(k), v])),
          collections: new Map(l.collections.map((c) => [c.id, c.name])),
        }),
      () => {},
    );
  }, []);

  const clear = async () => {
    if (
      !window.confirm(
        "Clear your whole spin history? This can't be undone. Games you marked Never or Not tonight stay out of the pool; undo those in Settings.",
      )
    ) {
      return;
    }
    try {
      await sendJson("DELETE", "/api/picks");
      setPicks([]);
      setMore(false);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  if (error) return <p className="bad">{error}</p>;
  if (!picks) return <p className="muted">Loading…</p>;
  if (!picks.length) {
    return (
      <p className="muted">
        No spins yet. <Link to="/spin">Spin the backlog</Link>.
      </p>
    );
  }

  return (
    <div className="history">
      <div className="history-head">
        <h2>History</h2>
        <button className="secondary danger" onClick={clear}>
          Clear history
        </button>
      </div>
      <ul className="history-list">
        {picks.map((h) => {
          const header = imageUrl(h.appid, "header", h.img.header);
          const played = h.playtimeNow !== null && h.playtimeAtPick !== null ? h.playtimeNow - h.playtimeAtPick : 0;
          const summary = filterSummary(h, names);
          return (
            <li key={h.id}>
              <Link to={`/game/${h.appid}`} className="history-thumb" tabIndex={-1} aria-hidden>
                {header ? <img src={header} alt="" loading="lazy" /> : <div className="thumb-blank" />}
              </Link>
              <div>
                <Link to={`/game/${h.appid}`} className="history-name">
                  {h.name}
                </Link>
                <div className="muted small">
                  {when(h.pickedAt)}
                  {summary && ` · ${summary}`}
                </div>
              </div>
              <div className="history-outcome">
                <span className={`outcome ${h.outcome ?? "none"}`}>{h.outcome ? OUTCOME_LABELS[h.outcome] : "No choice"}</span>
                {played > 0 && <span className="muted small">played {formatPlaytime(played)} since</span>}
              </div>
            </li>
          );
        })}
      </ul>
      {more && (
        <button className="secondary" onClick={() => load(picks.at(-1)!.id)}>
          Load more
        </button>
      )}
    </div>
  );
}
