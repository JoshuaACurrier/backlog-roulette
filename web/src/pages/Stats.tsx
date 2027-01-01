import { useEffect, useState } from "react";
import { formatDate, formatPlaytime, getJson, imageUrl } from "../api";
import { ChartCard, ColumnChart, DotPairs, LineChart, SegmentedBar, ShareRows, StatTile, type Series } from "../charts";
import { Link } from "../router";
import { canEdit } from "../session";

type Outcome = "play" | "reroll" | "not_tonight" | "never" | "none";

interface StatsReport {
  totals: { owned: number; playable: number; unplayed: number; minutes: number; backlog: number; ranked: number };
  buyVsPlay: { genre: string; unplayed: number; unplayedShare: number; minutes: number; minutesShare: number }[];
  eras: { year: number; played: number; unplayed: number }[];
  undated: { played: number; unplayed: number };
  oldestUnplayed: { appid: number; name: string; year: number; img: string | null } | null;
  anotherShot: { count: number; games: { appid: number; name: string; playtime: number; lastPlayed: number | null; img: string | null }[] };
  backlogTrend: { day: string; backlog: number; unplayed: number }[];
  minutesByMonth: { month: string; minutes: number }[];
  followThrough: { outcomes: Record<Outcome, number>; picks: number; playPicks: number; playedSince: number; minutes: number };
  tierByGenre: { genre: string; counts: { s: number; a: number; b: number; c: number; d: number; f: number }; total: number }[];
  snapshots: { days: number; since: string | null; playLogDays: number };
}

const pct = (n: number) => `${(n * 100).toFixed(n > 0 && n < 0.1 ? 1 : 0)}%`;
const hours = (minutes: number) => Math.round(minutes / 60);
const fmtHours = (n: number) => `${n.toLocaleString()} h`;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const monthLabel = (m: string) => `${MONTHS[Number(m.slice(5, 7)) - 1]} ${m.slice(0, 4)}`;
const dayLabel = (d: string) => `${MONTHS[Number(d.slice(5, 7)) - 1]} ${Number(d.slice(8, 10))}`;

const UNPLAYED: Series = { name: "Unplayed", color: "var(--viz-1)" };
const PLAYED: Series = { name: "Played", color: "var(--viz-muted)" };
const OUTCOMES: { id: Outcome; name: string; color: string; ink?: string }[] = [
  { id: "play", name: "Play", color: "var(--viz-1)" },
  { id: "reroll", name: "Reroll", color: "var(--viz-2)" },
  { id: "not_tonight", name: "Not tonight", color: "var(--viz-3)" },
  { id: "never", name: "Never", color: "var(--viz-4)", ink: "#111" },
  { id: "none", name: "No answer", color: "var(--viz-5)" },
];
const TIERS: Series[] = [
  { name: "S", color: "var(--viz-ord-1)" },
  { name: "A", color: "var(--viz-ord-2)" },
  { name: "B", color: "var(--viz-ord-3)" },
  { name: "C", color: "var(--viz-ord-4)" },
  { name: "D", color: "var(--viz-ord-5)" },
  { name: "F", color: "var(--viz-ord-6)" },
];

export function StatsPage() {
  const [report, setReport] = useState<StatsReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    getJson<StatsReport>("/api/stats").then(setReport, (e: Error) => setError(e.message));
  }, []);

  if (error) return <p className="error">{error}</p>;
  if (!report) return <p className="muted">Counting…</p>;
  const t = report.totals;
  if (!t.owned) return <p className="muted">No games yet. Stats appear after the first library sync.</p>;

  return (
    <div className="stats-page">
      <h1>Stats</h1>
      <section className="stat-tiles">
        <StatTile label="Games owned" value={t.owned.toLocaleString()} />
        <StatTile label="Never launched" value={t.unplayed.toLocaleString()} note={`${pct(t.unplayed / Math.max(t.playable, 1))} of ${t.playable.toLocaleString()} games`} />
        <StatTile label="Hours played" value={hours(t.minutes).toLocaleString()} />
        <StatTile label="Backlog in the pool" value={t.backlog.toLocaleString()} note="what a spin draws from" />
        <StatTile label="Ranked" value={t.ranked.toLocaleString()} note="on the tier list" />
      </section>
      <BuyVsPlay report={report} />
      <Eras report={report} />
      <AnotherShot report={report} />
      <div className="stats-pair">
        <BacklogTrend report={report} />
        <HoursByMonth report={report} />
      </div>
      <FollowThrough report={report} />
      <TierByGenre report={report} />
    </div>
  );
}

function BuyVsPlay({ report }: { report: StatsReport }) {
  const rows = report.buyVsPlay;
  if (!rows.length) return null;
  const series: [Series, Series] = [
    { name: "Share of unplayed games", color: "var(--viz-1)" },
    { name: "Share of hours played", color: "var(--viz-2)" },
  ];
  const buy = [...rows].sort((a, b) => b.unplayedShare - b.minutesShare - (a.unplayedShare - a.minutesShare))[0];
  const play = [...rows].sort((a, b) => b.minutesShare - b.unplayedShare - (a.minutesShare - a.unplayedShare))[0];
  return (
    <ChartCard
      title="What you buy vs. what you play"
      subtitle={
        <>
          <strong>{buy.genre}</strong> is {pct(buy.unplayedShare)} of your unplayed pile but {pct(buy.minutesShare)} of your hours.
          {play.minutesShare > play.unplayedShare && (
            <>
              {" "}
              <strong>{play.genre}</strong> runs the other way: {pct(play.minutesShare)} of hours from {pct(play.unplayedShare)} of the pile.
            </>
          )}
        </>
      }
      legend={series}
      table={{
        columns: ["Genre", "Unplayed games", "Share of unplayed", "Hours", "Share of hours"],
        rows: rows.map((r) => [r.genre, r.unplayed, pct(r.unplayedShare), hours(r.minutes), pct(r.minutesShare)]),
      }}
    >
      <DotPairs rows={rows.map((r) => ({ label: r.genre, a: r.unplayedShare, b: r.minutesShare }))} series={series} format={pct} />
    </ChartCard>
  );
}

function Eras({ report }: { report: StatsReport }) {
  const eras = report.eras;
  if (!eras.length) return null;
  const span = eras.length;
  const every = span > 30 ? 5 : span > 12 ? 2 : 1;
  const oldest = report.oldestUnplayed;
  const undated = report.undated.played + report.undated.unplayed;
  return (
    <ChartCard
      title="Your library by release year"
      subtitle={
        <>
          {oldest && (
            <>
              The oldest game you've never launched is{" "}
              <Link to={`/game/${oldest.appid}`}>
                <strong>{oldest.name}</strong>
              </Link>{" "}
              ({oldest.year}).{" "}
            </>
          )}
          {undated > 0 && `${undated.toLocaleString()} games have no release date and aren't shown.`}
        </>
      }
      legend={[UNPLAYED, PLAYED]}
      table={{ columns: ["Year", "Unplayed", "Played"], rows: eras.map((e) => [String(e.year), e.unplayed, e.played]) }}
    >
      <ColumnChart
        data={eras.map((e) => ({ label: String(e.year), values: [e.unplayed, e.played] }))}
        series={[UNPLAYED, PLAYED]}
        tickFor={(label, i) => i === 0 || i === span - 1 || (Number(label) % every === 0 && i > 1 && i < span - 2)}
      />
    </ChartCard>
  );
}

function AnotherShot({ report }: { report: StatsReport }) {
  const { count, games } = report.anotherShot;
  return (
    <section className="card another-shot">
      <header className="viz-head">
        <div>
          <h3>Give it another shot</h3>
          <p className="viz-sub">
            {count
              ? `${count.toLocaleString()} games you played for one to three hours and haven't touched in a year. Long enough to start, not long enough to judge.`
              : "No games played for one to three hours and left alone for a year. Nothing to revisit."}
          </p>
        </div>
        {count > 0 && canEdit() && (
          <Link to="/spin?col=_shot" className="button">
            Spin from these
          </Link>
        )}
      </header>
      {games.length > 0 && (
        <div className="shot-row">
          {games.map((g) => {
            const src = imageUrl(g.appid, "capsule", g.img);
            return (
              <Link key={g.appid} to={`/game/${g.appid}`} className="card-game" title={g.name}>
                {src ? <img src={src} alt="" loading="lazy" decoding="async" /> : <div className="placeholder">{g.name}</div>}
                <span className="name">{g.name}</span>
                <span className="shot-meta">
                  {formatPlaytime(g.playtime)} · {g.lastPlayed ? formatDate(g.lastPlayed) : "date unknown"}
                </span>
              </Link>
            );
          })}
        </div>
      )}
    </section>
  );
}

function BacklogTrend({ report }: { report: StatsReport }) {
  const points = report.backlogTrend;
  const s = report.snapshots;
  return (
    <ChartCard
      title="Backlog over time"
      subtitle={s.since ? `A snapshot a day since ${s.since}.` : "A snapshot is taken after each daily sync."}
      table={points.length ? { columns: ["Day", "Backlog", "Unplayed"], rows: points.map((p) => [p.day, p.backlog, p.unplayed]) } : undefined}
    >
      {points.length < 2 ? (
        <p className="viz-empty">The line starts once there are two days of snapshots{points.length ? ` (today: ${points[0].backlog.toLocaleString()})` : ""}.</p>
      ) : (
        <LineChart data={points.map((p) => ({ label: dayLabel(p.day), value: p.backlog }))} name="Games in the backlog" />
      )}
    </ChartCard>
  );
}

function HoursByMonth({ report }: { report: StatsReport }) {
  const months = report.minutesByMonth;
  return (
    <ChartCard
      title="Hours played per month"
      subtitle="Counted from each sync's playtime changes, so it starts the day logging began."
      table={months.length ? { columns: ["Month", "Hours"], rows: months.map((m) => [m.month, Math.round((m.minutes / 60) * 10) / 10]) } : undefined}
    >
      {months.length === 0 ? (
        <p className="viz-empty">No playtime logged yet. Play something and it shows up after the next sync.</p>
      ) : (
        <ColumnChart
          data={months.map((m) => ({ label: monthLabel(m.month), values: [Math.round((m.minutes / 60) * 10) / 10] }))}
          series={[{ name: "Hours", color: "var(--viz-1)" }]}
          format={fmtHours}
          height={200}
        />
      )}
    </ChartCard>
  );
}

function FollowThrough({ report }: { report: StatsReport }) {
  const f = report.followThrough;
  return (
    <ChartCard
      title="Spin follow-through"
      subtitle={
        f.picks === 0
          ? undefined
          : f.playPicks
            ? `You said "Play" to ${f.playPicks} of ${f.picks} picks, and put 30+ minutes into ${f.playedSince} of them since (${formatPlaytime(f.minutes)} in all).`
            : `${f.picks} picks so far, none answered "Play" yet.`
      }
      table={f.picks ? { columns: ["Answer", "Picks"], rows: OUTCOMES.map((o) => [o.name, f.outcomes[o.id]]) } : undefined}
    >
      {f.picks === 0 ? (
        <p className="viz-empty">
          No spins yet.{canEdit() && <> <Link to="/spin">Spin the wheel</Link>.</>}
        </p>
      ) : (
        <SegmentedBar parts={OUTCOMES.map((o) => ({ name: o.name, value: f.outcomes[o.id], color: o.color, ink: o.ink }))} />
      )}
    </ChartCard>
  );
}

function TierByGenre({ report }: { report: StatsReport }) {
  const rows = report.tierByGenre;
  return (
    <ChartCard
      title="Tier mix by genre"
      subtitle={rows.length ? "Genres with at least three ranked games. Never again is left out." : undefined}
      legend={rows.length ? TIERS : undefined}
      table={
        rows.length
          ? { columns: ["Genre", "S", "A", "B", "C", "D", "F", "Ranked"], rows: rows.map((r) => [r.genre, r.counts.s, r.counts.a, r.counts.b, r.counts.c, r.counts.d, r.counts.f, r.total]) }
          : undefined
      }
    >
      {rows.length === 0 ? (
        <p className="viz-empty">
          Rank a few games on the <Link to="/tiers">tier list</Link> to see this.
        </p>
      ) : (
        <ShareRows rows={rows.map((r) => ({ label: r.genre, parts: [r.counts.s, r.counts.a, r.counts.b, r.counts.c, r.counts.d, r.counts.f] }))} series={TIERS} />
      )}
    </ChartCard>
  );
}
