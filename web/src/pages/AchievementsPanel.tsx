import { useEffect, useState } from "react";
import { formatDate, getJson, type Achievement, type Achievements } from "../api";

type Show = "all" | "unlocked" | "locked";
const FIRST = 12;

/** Unlocked newest first, then locked from the most common (the likeliest next) to the rarest. */
function ordered(items: Achievement[]): Achievement[] {
  const unlocked = items.filter((a) => a.achieved).sort((a, b) => (b.unlockTime ?? 0) - (a.unlockTime ?? 0));
  const locked = items.filter((a) => !a.achieved).sort((a, b) => (b.percent ?? -1) - (a.percent ?? -1));
  return [...unlocked, ...locked];
}

function iconUrl(appid: number, a: Achievement): string | null {
  if (a.achieved || !a.iconGrayV) return a.iconV ? `/api/img/${appid}/ach/${a.index}?v=${a.iconV}` : null;
  return `/api/img/${appid}/achgray/${a.index}?v=${a.iconGrayV}`;
}

/** The game page's achievements: progress, then the list. Hidden when the game has none. */
export function AchievementsPanel({ appid }: { appid: number }) {
  const [data, setData] = useState<Achievements | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [show, setShow] = useState<Show>("all");
  const [all, setAll] = useState(false);
  const [revealed, setRevealed] = useState<Set<number>>(new Set());

  useEffect(() => {
    setData(null);
    setError(null);
    setAll(false);
    setRevealed(new Set());
    getJson<Achievements>(`/api/games/${appid}/achievements`).then(setData, (e: Error) => setError(e.message));
  }, [appid]);

  if (error) return <p className="muted small">Achievements unavailable: {error}</p>;
  if (!data) return <p className="muted small">Loading achievements…</p>;
  if (!data.has) return null;

  const pct = Math.round((data.unlocked / data.total) * 100);
  const list = ordered(data.items).filter((a) => show === "all" || (show === "unlocked") === a.achieved);
  const shown = all ? list : list.slice(0, FIRST);

  return (
    <section className="achievements">
      <div className="ach-head">
        <h2>Achievements</h2>
        <span>
          <strong>{data.unlocked}</strong> / {data.total} · {pct}%
        </span>
        <div className="segmented small" role="group" aria-label="Show">
          {(["all", "unlocked", "locked"] as Show[]).map((s) => (
            <button key={s} className={show === s ? "on" : ""} onClick={() => setShow(s)}>
              {s === "all" ? "All" : s === "unlocked" ? "Unlocked" : "Locked"}
            </button>
          ))}
        </div>
      </div>
      <div className="ach-bar" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
        <span style={{ width: `${pct}%` }} />
      </div>
      {data.stale && (
        <p className="muted small">
          Couldn't refresh from Steam ({data.stale}); showing the copy from {formatDate(data.fetchedAt)}.
        </p>
      )}
      <ul className="ach-list">
        {shown.map((a) => {
          const secret = a.hidden && !a.achieved && !revealed.has(a.index);
          const src = iconUrl(appid, a);
          return (
            <li key={a.apiName} className={a.achieved ? "got" : ""}>
              {src ? <img src={src} alt="" loading="lazy" className={!a.achieved && !a.iconGrayV ? "gray" : ""} /> : <span className="ach-blank" />}
              <div>
                {secret ? (
                  <button className="link-button" onClick={() => setRevealed((r) => new Set(r).add(a.index))}>
                    Hidden achievement · reveal
                  </button>
                ) : (
                  <>
                    <div className="ach-name">{a.name}</div>
                    {a.description && <div className="muted small">{a.description}</div>}
                  </>
                )}
              </div>
              <div className="ach-meta small">
                {a.achieved && a.unlockTime ? <span>{formatDate(a.unlockTime)}</span> : null}
                {a.percent !== null && (
                  <span className={a.percent < 10 ? "rare" : "muted"} title="Share of all players who have it">
                    {a.percent}%
                  </span>
                )}
              </div>
            </li>
          );
        })}
      </ul>
      {list.length > FIRST && (
        <button className="secondary" onClick={() => setAll((x) => !x)}>
          {all ? "Show fewer" : `Show all ${list.length}`}
        </button>
      )}
    </section>
  );
}
