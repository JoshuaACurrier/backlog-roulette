import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { formatPlaytime, getJson, imageUrl, TIERS } from "../api";
import { Link, useQueryState } from "../router";
import { session } from "../session";
import { ShareActions, usePng } from "../share";
import { renderWrappedImage } from "../wrappedImage";

type Tier = "s" | "a" | "b" | "c" | "d" | "f" | "never";

interface GameRef {
  appid: number;
  name: string;
  img: string | null;
  playtime: number;
}

interface Wrapped {
  period: { kind: "year" | "month"; key: string; label: string; start: number; end: number; partial: boolean };
  played: { count: number; games: GameRef[] };
  hours: {
    minutes: number;
    days: number;
    longestStreak: number;
    since: string | null;
    top: (GameRef & { minutes: number })[];
    busiestDay: { day: string; minutes: number } | null;
  } | null;
  achievements: {
    unlocked: number;
    games: number;
    rarest: { appid: number; game: string; name: string; description: string; percent: number; index: number; iconV: string | null }[];
    perfect: GameRef[];
    coverage: { have: number; of: number };
  };
  tiers: { placed: number; counts: Record<Tier, number>; top: GameRef[]; favoriteGenre: { genre: string; ranked: number; average: number } | null };
  spins: { picks: number; play: number; followed: number; brackets: number; rerolls: number; never: number };
  backlog: { from: number; to: number; fromDay: string; toDay: string } | null;
  persona: { plays: string | null; hoards: string | null };
  oldest: (GameRef & { year: number }) | null;
}

interface WrappedResponse {
  periods: { years: string[]; months: string[] };
  wrapped: Wrapped;
}

interface Slide {
  id: string;
  tone: string;
  body: ReactNode;
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const periodLabel = (key: string) => (key.length === 4 ? key : `${MONTHS[Number(key.slice(5, 7)) - 1]} ${key.slice(0, 4)}`);
const dayLabel = (d: string) => new Date(`${d}T12:00:00`).toLocaleDateString(undefined, { month: "long", day: "numeric" });
const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
const hoursOf = (minutes: number) => (minutes >= 600 ? Math.round(minutes / 60).toLocaleString() : (Math.round(minutes / 6) / 10).toLocaleString());

function Cover({ game, big }: { game: GameRef; big?: boolean }) {
  const src = imageUrl(game.appid, "capsule", game.img);
  return (
    <Link to={`/game/${game.appid}`} className={`wr-cover${big ? " big" : ""}`} title={game.name}>
      {src ? <img src={src} alt={game.name} /> : <span>{game.name}</span>}
    </Link>
  );
}

function buildSlides(w: Wrapped): Slide[] {
  const slides: Slide[] = [];
  const when = w.period.label;
  const yearly = w.period.kind === "year";

  slides.push({
    id: "intro",
    tone: "tone-intro",
    body: (
      <>
        <p className="wr-kicker">Backlog Roulette</p>
        <h2 className="wr-huge">
          {session().own ? "Your" : `${session().person.name}'s`} {when}
          <br />
          in games
        </h2>
        {w.period.partial && <p className="wr-note">So far: the {yearly ? "year" : "month"} isn't over yet.</p>}
        <p className="wr-hint">Tap, swipe or press → to go on</p>
      </>
    ),
  });

  if (w.played.count) {
    slides.push({
      id: "played",
      tone: "tone-blue",
      body: (
        <>
          <p className="wr-kicker">You played</p>
          <p className="wr-number">{w.played.count.toLocaleString()}</p>
          <p className="wr-line">{w.played.count === 1 ? "game" : "different games"}</p>
          <div className="wr-covers">
            {w.played.games.map((g) => (
              <Cover key={g.appid} game={g} />
            ))}
          </div>
          {yearly && <p className="wr-note">Ordered by lifetime hours: Steam doesn't say how many of them fell in {when}.</p>}
        </>
      ),
    });
  }

  if (w.hours) {
    const h = w.hours;
    const top = h.top[0];
    slides.push({
      id: "hours",
      tone: "tone-orange",
      body: (
        <>
          <p className="wr-kicker">Time logged</p>
          <p className="wr-number">{hoursOf(h.minutes)}</p>
          <p className="wr-line">
            hours across {plural(h.days, "day")}
            {h.longestStreak > 1 && <>, with a {h.longestStreak}-day streak</>}
          </p>
          {top && (
            <div className="wr-feature">
              <Cover game={top} big />
              <div>
                <p className="wr-sub">Most played</p>
                <p className="wr-title">{top.name}</p>
                <p className="wr-sub">{formatPlaytime(top.minutes)}</p>
              </div>
            </div>
          )}
          {h.busiestDay && h.days > 1 && (
            <p className="wr-line small">
              Biggest day: {dayLabel(h.busiestDay.day)}, {formatPlaytime(h.busiestDay.minutes)}
            </p>
          )}
          {h.since && <p className="wr-note">Logged since {dayLabel(h.since)}, when the daily snapshot started.</p>}
        </>
      ),
    });
  }

  if (w.oldest) {
    slides.push({
      id: "oldest",
      tone: "tone-teal",
      body: (
        <>
          <p className="wr-kicker">Time traveller</p>
          <div className="wr-feature">
            <Cover game={w.oldest} big />
            <div>
              <p className="wr-line">The oldest game you played was</p>
              <p className="wr-title">{w.oldest.name}</p>
              <p className="wr-number small">{w.oldest.year}</p>
            </div>
          </div>
        </>
      ),
    });
  }

  const a = w.achievements;
  if (a.unlocked || (a.coverage.of && a.coverage.have < a.coverage.of)) {
    const rare = a.rarest[0];
    slides.push({
      id: "achievements",
      tone: "tone-gold",
      body: (
        <>
          <p className="wr-kicker">Achievements</p>
          {a.unlocked ? (
            <>
              <p className="wr-number">{a.unlocked.toLocaleString()}</p>
              <p className="wr-line">unlocked in {plural(a.games, "game")}</p>
              {rare && (
                <div className="wr-rare">
                  {rare.iconV && <img src={`/api/img/${rare.appid}/ach/${rare.index}?v=${rare.iconV}`} alt="" />}
                  <div>
                    <p className="wr-sub">Rarest: only {rare.percent}% of players have it</p>
                    <p className="wr-title">{rare.name}</p>
                    <p className="wr-sub">{rare.game}</p>
                  </div>
                </div>
              )}
              {a.perfect.length > 0 && (
                <p className="wr-line small">
                  Every achievement in {a.perfect.map((g) => g.name).join(", ")}
                </p>
              )}
            </>
          ) : (
            <p className="wr-line">Your achievements are still on their way from Steam.</p>
          )}
          {a.coverage.have < a.coverage.of && (
            <p className="wr-note">
              Counted from {a.coverage.have} of the {a.coverage.of} games you played; the rest are fetched in the background.
            </p>
          )}
        </>
      ),
    });
  }

  if (w.tiers.placed) {
    slides.push({
      id: "tiers",
      tone: "tone-pink",
      body: (
        <>
          <p className="wr-kicker">The tier list</p>
          <p className="wr-number">{w.tiers.placed.toLocaleString()}</p>
          <p className="wr-line">{w.tiers.placed === 1 ? "game ranked" : "games ranked"}</p>
          <div className="wr-tiers">
            {TIERS.filter((t) => w.tiers.counts[t.id]).map((t) => (
              <span key={t.id} className="wr-tier" style={{ background: t.color, color: t.ink }}>
                <strong>{t.label}</strong> {w.tiers.counts[t.id]}
              </span>
            ))}
          </div>
          {w.tiers.top.length > 0 && (
            <>
              <p className="wr-sub">New in S tier</p>
              <div className="wr-covers">
                {w.tiers.top.map((g) => (
                  <Cover key={g.appid} game={g} />
                ))}
              </div>
            </>
          )}
          {w.tiers.favoriteGenre && yearly && (
            <p className="wr-line small">
              You rate <strong>{w.tiers.favoriteGenre.genre}</strong> highest of any genre
            </p>
          )}
        </>
      ),
    });
  }

  const s = w.spins;
  if (s.picks) {
    slides.push({
      id: "spins",
      tone: "tone-violet",
      body: (
        <>
          <p className="wr-kicker">The wheel</p>
          <p className="wr-number">{s.picks.toLocaleString()}</p>
          <p className="wr-line">{s.picks === 1 ? "spin" : "spins"}</p>
          <ul className="wr-list">
            {s.play > 0 && (
              <li>
                You said <strong>Play</strong> {s.play === 1 ? "once" : `${s.play} times`}, and really played {s.followed} of them
              </li>
            )}
            {s.brackets > 0 && <li>{plural(s.brackets, "bracket")} fought to the end</li>}
            {s.rerolls > 0 && <li>{plural(s.rerolls, "reroll")}</li>}
            {s.never > 0 && <li>{plural(s.never, "game")} ruled out for good</li>}
          </ul>
        </>
      ),
    });
  }

  if (w.backlog) {
    const diff = w.backlog.to - w.backlog.from;
    slides.push({
      id: "backlog",
      tone: diff <= 0 ? "tone-teal" : "tone-orange",
      body: (
        <>
          <p className="wr-kicker">The backlog</p>
          <p className="wr-number">
            {w.backlog.from.toLocaleString()} → {w.backlog.to.toLocaleString()}
          </p>
          <p className="wr-line">
            {diff < 0 ? `${plural(-diff, "game")} cleared` : diff > 0 ? `${plural(diff, "game")} more than it started with` : "Holding steady"}
          </p>
          <p className="wr-note">
            {dayLabel(w.backlog.fromDay)} to {dayLabel(w.backlog.toDay)}
          </p>
        </>
      ),
    });
  }

  if (w.persona.plays) {
    slides.push({
      id: "persona",
      tone: "tone-intro",
      body: (
        <>
          <p className="wr-kicker">Your player type</p>
          <h2 className="wr-big">
            {w.persona.plays} player
            {w.persona.hoards && (
              <>
                <br />
                <span className="wr-soft">who hoards {w.persona.hoards}</span>
              </>
            )}
          </h2>
          <p className="wr-note">From your whole library: where your hours go, and what piles up unplayed.</p>
        </>
      ),
    });
  }
  return slides;
}

function summaryImage(w: Wrapped) {
  const stats: { value: string; label: string }[] = [];
  if (w.played.count) stats.push({ value: w.played.count.toLocaleString(), label: w.played.count === 1 ? "game played" : "games played" });
  if (w.hours) stats.push({ value: hoursOf(w.hours.minutes), label: w.hours.since ? "hours logged (since the snapshot)" : "hours logged" });
  if (w.achievements.unlocked) stats.push({ value: w.achievements.unlocked.toLocaleString(), label: w.achievements.unlocked === 1 ? "achievement" : "achievements" });
  if (w.tiers.placed) stats.push({ value: w.tiers.placed.toLocaleString(), label: w.tiers.placed === 1 ? "game ranked" : "games ranked" });
  if (w.spins.picks) stats.push({ value: w.spins.picks.toLocaleString(), label: w.spins.picks === 1 ? "spin of the wheel" : "spins of the wheel" });
  if (w.oldest) stats.push({ value: String(w.oldest.year), label: "oldest game played" });
  const lines: string[] = [];
  const rare = w.achievements.rarest[0];
  if (rare) lines.push(`Rarest achievement: ${rare.name} (${rare.game}), ${rare.percent}% of players`);
  if (w.persona.plays) lines.push(`${w.persona.plays} player${w.persona.hoards ? ` who hoards ${w.persona.hoards}` : ""}`);
  // Logged hours pick the games when there are enough of them; otherwise lifetime hours do.
  const games = ((w.hours?.top.length ?? 0) >= 3 ? w.hours!.top : w.played.games).map((g) => ({ name: g.name, src: imageUrl(g.appid, "capsule", g.img) }));
  return renderWrappedImage({ title: `My ${w.period.label} in games`, subtitle: w.period.partial ? "So far" : "Wrapped", stats, games, lines });
}

function Summary({ w }: { w: Wrapped }) {
  const png = usePng(() => summaryImage(w), [w]);
  return (
    <>
      <p className="wr-kicker">That's your {w.period.label}</p>
      <div className="wr-summary">{png ? <img src={png.url} alt={`Summary of ${w.period.label}`} /> : <p className="wr-note">Drawing…</p>}</div>
      <ShareActions png={png} filename={`wrapped-${w.period.key}.png`} title={`My ${w.period.label} in games`} />
    </>
  );
}

export function WrappedPage() {
  const [q, setQ] = useQueryState({ period: "" });
  const [data, setData] = useState<WrappedResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [index, setIndex] = useState(0);
  const stage = useRef<HTMLDivElement>(null);
  const swipe = useRef<{ x: number; y: number } | null>(null);

  useEffect(() => {
    setError(null);
    getJson<WrappedResponse>(`/api/wrapped${q.period ? `?period=${encodeURIComponent(q.period)}` : ""}`).then(
      (r) => {
        setData(r);
        setIndex(0);
      },
      (e: Error) => setError(e.message),
    );
  }, [q.period]);

  const slides = useMemo(() => {
    if (!data) return [];
    const w = data.wrapped;
    return [...buildSlides(w), { id: "summary", tone: "tone-summary", body: <Summary w={w} /> }];
  }, [data]);
  const last = slides.length - 1;
  const go = (d: number) => setIndex((i) => Math.min(Math.max(i + d, 0), last));

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) return;
      if (e.key === "ArrowRight" || e.key === " ") {
        e.preventDefault();
        go(1);
      }
      if (e.key === "ArrowLeft") go(-1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [last]);

  if (error) return <p className="error">{error}</p>;
  if (!data) return <p className="muted">Wrapping…</p>;
  const periods = data.periods;
  const current = data.wrapped.period.key;
  const slide = slides[Math.min(index, last)];

  return (
    <div className="wrapped-page">
      <div className="wr-top">
        <h1>Wrapped</h1>
        <select value={current} onChange={(e) => setQ({ period: e.target.value })} aria-label="Period">
          <optgroup label="Years">
            {periods.years.map((y) => (
              <option key={y} value={y}>
                {y}
              </option>
            ))}
          </optgroup>
          <optgroup label="Months">
            {periods.months.map((m) => (
              <option key={m} value={m}>
                {periodLabel(m)}
              </option>
            ))}
          </optgroup>
        </select>
      </div>
      <div
        ref={stage}
        className={`wr-stage ${slide.tone}`}
        onPointerDown={(e) => (swipe.current = { x: e.clientX, y: e.clientY })}
        onPointerUp={(e) => {
          const start = swipe.current;
          swipe.current = null;
          if (!start || (e.target as HTMLElement).closest("a, button, select")) return;
          const dx = e.clientX - start.x;
          if (Math.abs(dx) > 40 && Math.abs(dx) > Math.abs(e.clientY - start.y)) return go(dx < 0 ? 1 : -1);
          if (Math.abs(dx) < 10) {
            const r = stage.current!.getBoundingClientRect();
            go(e.clientX - r.left < r.width / 3 ? -1 : 1);
          }
        }}
      >
        <div className="wr-progress" aria-hidden="true">
          {slides.map((s, i) => (
            <span key={s.id} className={i < index ? "done" : i === index ? "on" : ""} />
          ))}
        </div>
        <section className="wr-slide" key={`${current}-${slide.id}`} aria-live="polite">
          {slide.body}
        </section>
        <div className="wr-nav">
          <button className="secondary" onClick={() => go(-1)} disabled={index === 0} aria-label="Previous">
            ←
          </button>
          <span className="wr-count">
            {index + 1} / {slides.length}
          </span>
          <button className="secondary" onClick={() => go(1)} disabled={index >= last} aria-label="Next">
            →
          </button>
        </div>
      </div>
    </div>
  );
}
