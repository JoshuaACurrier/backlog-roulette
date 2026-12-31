import { useEffect, useMemo, useRef, useState } from "react";
import {
  getJson,
  imageUrl,
  sendJson,
  type CollectionSummary,
  type GameDetail,
  type Outcome,
  type PoolInfo,
  type SpinFilters,
  type SpinGame,
  type SpinResult,
  type SpinStyle,
  type Bracket,
  type BracketGame,
  DECK_LABELS,
} from "../api";
import { chime, confetti, CONFETTI_KEY, reducedMotion, SOUND_KEY, thunk, tick, unlockAudio, watchStrip } from "../fx";
import { quickFacts } from "../facts";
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
} from "../filters";
import { Link } from "../router";
import { SetupNotices } from "../SetupNotices";

const DEFAULTS = { tags: "", mode: "any", col: "", hidden: "0", vr: "0", deck: "", taste: "0", hours: "", notime: "0", coop: "", players: "" };
/** "Exclude VR" and the Deck filter stick between visits: they're about the hardware at hand. */
const VR_KEY = "br.excludeVr";
const DECK_KEY = "br.deck";
const STYLE_KEY = "br.spinStyle";
const TASTE_KEY = "br.taste";
const MORE_KEY = "br.filtersOpen";
/** The other filters, remembered together. */
const REMEMBER = { key: "br.filters", names: ["tags", "mode", "col", "hidden", "hours", "notime", "coop", "players"] };
const CARD = 150;
const GAP = 12;
const STEP = CARD + GAP;
const SPIN_MS = 4200;
/** Delay before a reel starts, so its start position is on screen first. */
const START_DELAY = 40;

type Phase = "idle" | "spinning" | "bracket" | "revealed";
/** How the game is chosen: a reel, the three-reel slot, or a bracket you play through. */
type Mode = SpinStyle | "bracket";
const MODES: { id: Mode; label: string }[] = [
  { id: "strip", label: "Reel" },
  { id: "slots", label: "Three-reel slot" },
  { id: "bracket", label: "Bracket" },
];

/** The win, after the last reel stops (or at once with reduced motion). */
function celebrate(near?: Element | null) {
  chime();
  confetti(near);
}

/** The collection select's value for the "give it another shot" pool (see /stats). */
const SHOT_COL = "_shot";

export function SpinPage() {
  const [q, setQ] = useRememberedQuery(
    { ...DEFAULTS, vr: localStorage.getItem(VR_KEY) ?? "0", deck: localStorage.getItem(DECK_KEY) ?? "", taste: localStorage.getItem(TASTE_KEY) ?? "0" },
    REMEMBER,
  );
  const filters: SpinFilters = {
    ...readFilters(q),
    collection: q.col && q.col !== SHOT_COL ? q.col : undefined,
    shot: q.col === SHOT_COL,
    includeHidden: q.hidden === "1",
    excludeVr: q.vr === "1",
    taste: q.taste === "1",
  };
  const [seed, setSeed] = useState("");
  const [style, setStyleState] = useState<Mode>(() => MODES.find((m) => m.id === localStorage.getItem(STYLE_KEY))?.id ?? "strip");
  const setStyle = (v: Mode) => {
    localStorage.setItem(STYLE_KEY, v);
    setStyleState(v);
  };
  const [sound, setSound] = usePref(SOUND_KEY);
  const [party, setParty] = usePref(CONFETTI_KEY);

  const [pool, setPool] = useState<PoolInfo | null>(null);
  const [collections, setCollections] = useState<CollectionSummary[]>([]);
  const [showMore, setShowMore] = usePref(MORE_KEY, false);
  const [phase, setPhase] = useState<Phase>("idle");
  const [result, setResult] = useState<SpinResult | null>(null);
  const [bracket, setBracket] = useState<Bracket | null>(null);
  const [detail, setDetail] = useState<GameDetail | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    getJson<{ collections: CollectionSummary[] }>("/api/collections").then((r) => setCollections(r.collections), () => {});
  }, []);

  const poolQuery = new URLSearchParams({
    ...(filters.tags?.length ? { tags: filters.tags.join(","), tagMode: filters.tagMode! } : {}),
    ...(filters.collection ? { collection: filters.collection } : {}),
    ...(filters.includeHidden ? { includeHidden: "1" } : {}),
    ...(filters.excludeVr ? { excludeVr: "1" } : {}),
    ...(filters.deck ? { deck: filters.deck } : {}),
    ...(filters.shot ? { shot: "1" } : {}),
    ...(filters.maxHours ? { maxHours: String(filters.maxHours), ...(filters.unknownTime ? { unknownTime: "1" } : {}) } : {}),
    ...(filters.coop ? { coop: filters.coop, ...(filters.players ? { players: String(filters.players) } : {}) } : {}),
  }).toString();
  /** The newest pool request: an older one that answers late is dropped. */
  const latestPool = useRef(0);
  const refreshPool = () => {
    const n = ++latestPool.current;
    return getJson<PoolInfo>(`/api/pool?${poolQuery}`).then(
      (p) => void (n === latestPool.current && setPool(p)),
      (e: Error) => setError(e.message),
    );
  };
  useEffect(() => {
    void refreshPool();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [poolQuery]);

  // A remembered collection may since have been deleted in Steam.
  useEffect(() => {
    if (q.col && q.col !== SHOT_COL && collections.length && !collections.some((c) => c.id === q.col)) setQ({ col: "" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [collections, q.col]);

  const tagNames = new Map(pool?.tags.map((t) => [t.id, t.name]) ?? []);
  const doSpin = async (phrase = seed) => {
    setError(null);
    setNotice(null);
    setDetail(null);
    unlockAudio();
    const body = { ...filters, taste: filters.taste && !tasteLocked, ...(phrase.trim() ? { seed: phrase } : {}) };
    if (style === "bracket") {
      try {
        setBracket(await sendJson<Bracket>("POST", "/api/bracket", body));
        setResult(null);
        setPhase("bracket");
      } catch (e) {
        setError((e as Error).message);
        setPhase("idle");
      }
      return;
    }
    try {
      const r = await sendJson<SpinResult>("POST", "/api/spin", { ...body, style });
      getJson<GameDetail>(`/api/games/${r.game.appid}`).then(setDetail, () => {});
      setResult(r);
      if (reducedMotion()) {
        setPhase("revealed");
        chime();
      } else setPhase("spinning");
    } catch (e) {
      setError((e as Error).message);
      setPhase("idle");
    }
  };

  const crown = async (appid: number) => {
    if (!bracket) return;
    try {
      const r = await sendJson<SpinResult>("POST", "/api/bracket/winner", {
        ...filters,
        taste: filters.taste && !tasteLocked,
        ...(bracket.seed ? { seed: bracket.seed.phrase } : {}),
        appid,
        size: bracket.games.length,
      });
      getJson<GameDetail>(`/api/games/${r.game.appid}`).then(setDetail, () => {});
      setResult({ ...r, bracketSize: bracket.games.length });
      setBracket(null);
      setPhase("revealed");
      celebrate();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const choose = async (outcome: Outcome) => {
    if (!result) return;
    const game = result.game;
    if (outcome === "never" && !window.confirm(`Never offer ${game.name} again? You can undo this in Settings.`)) return;
    try {
      await sendJson("POST", `/api/picks/${result.pickId}/outcome`, { outcome });
    } catch (e) {
      setError((e as Error).message);
      return;
    }
    if (outcome === "play") {
      window.location.href = `steam://run/${game.appid}`;
      setNotice(`Launching ${game.name} in Steam. Have fun!`);
    } else if (outcome === "reroll") {
      // The same word would land on the same game, so a reroll is left to chance.
      setSeed("");
      await doSpin("");
    } else {
      setNotice(outcome === "never" ? `${game.name} won't be offered again.` : `${game.name} is out of the pool for a while.`);
      setPhase("idle");
      setResult(null);
      void refreshPool();
    }
  };

  const busy = phase === "spinning" || phase === "bracket";
  const tasteLocked = !!pool?.taste && pool.taste.ranked < pool.taste.minimum;
  const tasteOn = !!filters.taste && !tasteLocked;

  // These three stick between visits.
  const setVr = (on: boolean) => {
    localStorage.setItem(VR_KEY, on ? "1" : "0");
    setQ({ vr: on ? "1" : "0" });
  };
  const setDeck = (v: string) => {
    localStorage.setItem(DECK_KEY, v);
    setQ({ deck: v });
  };
  const setTaste = (on: boolean) => {
    localStorage.setItem(TASTE_KEY, on ? "1" : "0");
    setQ({ taste: on ? "1" : "0" });
  };
  /** What's switched on inside "Filters", shown as chips so it's never out of sight. */
  const active = [
    ...(filters.deck ? [{ key: "deck", label: deckLabel(filters.deck), remove: () => setDeck("") }] : []),
    ...(filters.excludeVr ? [{ key: "vr", label: "No VR", remove: () => setVr(false) }] : []),
    ...(filters.includeHidden ? [{ key: "hidden", label: "Hidden included", remove: () => setQ({ hidden: "0" }) }] : []),
    ...(tasteOn ? [{ key: "taste", label: "Leaning on tier list", remove: () => setTaste(false) }] : []),
    ...tagChips(q, setQ, (id) => tagNames.get(id)),
  ];
  const moreCount = active.length;
  const anyFilter = moreCount > 0 || !!q.col || !!filters.maxHours || !!filters.coop;
  const clearFilters = () => {
    localStorage.setItem(VR_KEY, "0");
    localStorage.setItem(DECK_KEY, "");
    localStorage.setItem(TASTE_KEY, "0");
    setQ({ ...DEFAULTS });
  };
  return (
    <div className="spin-page">
      <SetupNotices where="spin" />
      <section className="spin-panel card">
        <div className="spin-filters">
          <select value={q.col} onChange={(e) => setQ({ col: e.target.value })} aria-label="Collection" disabled={busy}>
            <option value="">From the whole backlog</option>
            <option value={SHOT_COL}>Give it another shot (1–3 h, idle a year)</option>
            {collections
              .filter((c) => c.id !== "hidden")
              .map((c) => (
                <option key={c.id} value={c.id}>
                  Only {c.name}
                </option>
              ))}
          </select>
          {(pool?.igdb || filters.maxHours) && <TimeSelect q={q} setQ={setQ} disabled={busy} />}
          <CoopSelects q={q} setQ={setQ} disabled={busy} counts={!!pool?.igdb} />
          <FiltersButton open={showMore} setOpen={setShowMore} count={moreCount} />
        </div>

        <NoTimeLine q={q} setQ={setQ} disabled={busy} count={pool?.noTime ?? 0} />
        {anyFilter && <ActiveFilters q={q} setQ={setQ} disabled={busy} chips={active} onClear={clearFilters} />}
        {showMore && (
          <MoreFilters q={q} setQ={setQ} disabled={busy} tags={pool?.tags ?? []}>
            <DeckSelect value={filters.deck ?? ""} onChange={setDeck} disabled={busy} />
            <label title="Leaves out games that need a headset. Games where VR is optional stay in.">
              <input type="checkbox" checked={filters.excludeVr} onChange={(e) => setVr(e.target.checked)} disabled={busy} /> Exclude VR
            </label>
            <label>
              <input type="checkbox" checked={filters.includeHidden} onChange={(e) => setQ({ hidden: e.target.checked ? "1" : "0" })} disabled={busy} />{" "}
              Include hidden
            </label>
            <label
              title={
                tasteLocked
                  ? `Rank at least ${pool!.taste!.minimum} games in the tier list first (${pool!.taste!.ranked} so far)`
                  : "Favours games that share tags with the ones you rank high, and plays down ones like your F tier. It leans, it doesn't decide."
              }
            >
              <input type="checkbox" checked={tasteOn} onChange={(e) => setTaste(e.target.checked)} disabled={busy || tasteLocked} /> Lean on my tier list
            </label>
          </MoreFilters>
        )}

        <div className="spin-go">
          <input
            className="seed"
            type="text"
            placeholder="Pick a word (optional)"
            value={seed}
            maxLength={100}
            onChange={(e) => setSeed(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && !busy && pool?.count && void doSpin()}
            aria-label="Seed phrase"
            disabled={busy}
          />
          <button className="spin" onClick={() => void doSpin()} disabled={busy || !pool?.count}>
            {phase === "bracket" ? "Bracket on…" : busy ? "Spinning…" : style === "bracket" ? "Start a bracket" : "Spin"}
          </button>
          <span className="muted">
            {pool ? `${pool.count.toLocaleString()} ${pool.count === 1 ? "game" : "games"} in the pool` : "…"}
            {pool && pool.skippedExclusions.length > 0 && ` · couldn't apply: ${pool.skippedExclusions.join(", ")}`}
          </span>
        </div>
        <div className="spin-prefs">
          <div className="segmented small" role="group" aria-label="Spin style">
            {MODES.map((m) => (
              <button key={m.id} className={style === m.id ? "on" : ""} onClick={() => setStyle(m.id)} disabled={busy}>
                {m.label}
              </button>
            ))}
          </div>
          <label>
            <input type="checkbox" checked={sound} onChange={(e) => setSound(e.target.checked)} /> Sound
          </label>
          <label title={reducedMotion() ? "Off while your system asks for reduced motion" : undefined}>
            <input type="checkbox" checked={party} onChange={(e) => setParty(e.target.checked)} /> Confetti
          </label>
        </div>
        {error && <p className="bad">{error}</p>}
        {notice && <p className="good">{notice}</p>}
      </section>

      {result && phase === "spinning" && !result.slots && (
        <Reel reel={result.reel} pickIndex={result.pickIndex} onDone={() => setPhase("revealed")} />
      )}
      {result && phase === "spinning" && result.slots && <Slots result={result} onDone={() => setPhase("revealed")} />}
      {bracket && phase === "bracket" && (
        <BracketView
          bracket={bracket}
          onWinner={(appid) => void crown(appid)}
          onCancel={() => {
            setBracket(null);
            setPhase("idle");
          }}
        />
      )}
      {result && phase === "revealed" && <Reveal result={result} detail={detail} onChoose={choose} />}

      <p className="muted spin-footer">
        <Link to="/history">History</Link> · <Link to="/settings">Randomizer settings</Link>
      </p>
    </div>
  );
}

function ReelCard({ game, won }: { game: SpinGame; won: boolean }) {
  const src = imageUrl(game.appid, "capsule", game.img.capsule);
  return (
    <div className={`reel-card${won ? " won" : ""}`} style={{ width: CARD }}>
      {src ? <img src={src} alt="" /> : <div className="placeholder">{game.name}</div>}
    </div>
  );
}

/**
 * A horizontal strip that decelerates onto the pick. It stops at a random point inside the
 * pick's card, with more cards after it, so the stop doesn't look staged.
 */
function Reel({ reel, pickIndex, onDone }: { reel: SpinGame[]; pickIndex: number; onDone: () => void }) {
  const frame = useRef<HTMLDivElement>(null);
  const strip = useRef<HTMLDivElement>(null);
  const [offset, setOffset] = useState<number | null>(null);
  const [moving, setMoving] = useState(false);
  const [landed, setLanded] = useState(false);

  useEffect(() => {
    frame.current?.scrollIntoView({ behavior: reducedMotion() ? "auto" : "smooth", block: "center" });
    const width = frame.current?.clientWidth ?? 900;
    const center = width / 2 - CARD / 2;
    // Where the pointer lands inside the pick's card: anywhere but its outer edges.
    const jitter = (Math.random() * 2 - 1) * (CARD / 2 - 14);
    setMoving(false);
    setLanded(false);
    setOffset(center);
    // Start once the start position is laid out. A timer, not animation frames: those don't
    // run in a background tab, which would leave the reel standing still.
    const a = setTimeout(() => {
      void strip.current?.offsetWidth;
      setMoving(true);
      setOffset(center - pickIndex * STEP + jitter);
    }, START_DELAY);
    const stopTicks = strip.current ? watchStrip(strip.current, "x", () => width / 2, STEP, () => tick()) : () => {};
    const land = setTimeout(() => {
      stopTicks();
      setLanded(true);
      celebrate(frame.current);
    }, SPIN_MS);
    const done = setTimeout(onDone, SPIN_MS + 900);
    return () => {
      stopTicks();
      clearTimeout(a);
      clearTimeout(land);
      clearTimeout(done);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reel]);

  return (
    <div className="reel" ref={frame}>
      <div className="reel-marker" />
      <div
        className="reel-strip"
        ref={strip}
        style={{
          gap: GAP,
          transform: `translateX(${offset ?? 0}px)`,
          transition: moving ? `transform ${SPIN_MS}ms cubic-bezier(0.12, 0.75, 0.15, 1)` : "none",
        }}
      >
        {reel.map((g, i) => (
          <ReelCard key={i} game={g} won={landed && i === pickIndex} />
        ))}
      </div>
    </div>
  );
}

const CELL = 168;
const CELL_GAP = 10;
const CELL_STEP = CELL + CELL_GAP;
const WINDOW_H = 300;
/** When each of the three reels stops, in ms: spaced out, so each stop gets its moment. */
const SLOT_STOPS = [3200, 5200, 8200];
/** The game reel crawls the last few cards. */
const SLOT_EASING = ["cubic-bezier(0.15, 0.7, 0.2, 1)", "cubic-bezier(0.15, 0.7, 0.2, 1)", "cubic-bezier(0.2, 0.55, 0.05, 1)"];

/**
 * Three vertical reels: genre, era, then the game. Each stops on the pick's value, one
 * after another; the game reel only shows games matching the first two.
 */
function Slots({ result, onDone }: { result: SpinResult; onDone: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const strips = [useRef<HTMLDivElement>(null), useRef<HTMLDivElement>(null), useRef<HTMLDivElement>(null)];
  const [moving, setMoving] = useState(false);
  const [landed, setLanded] = useState(0);
  const start = WINDOW_H / 2 - CELL / 2;
  const end = start - result.pickIndex * CELL_STEP;

  useEffect(() => {
    box.current?.scrollIntoView({ behavior: "smooth", block: "center" });
    setMoving(false);
    setLanded(0);
    const a = setTimeout(() => {
      void strips[0].current?.offsetHeight;
      setMoving(true);
    }, START_DELAY);
    const stops = strips.map((s, i) =>
      s.current ? watchStrip(s.current, "y", () => WINDOW_H / 2, CELL_STEP, () => tick(1 + i * 0.25)) : () => {},
    );
    const timers = SLOT_STOPS.map((ms, i) =>
      setTimeout(() => {
        stops[i]();
        setLanded(i + 1);
        if (i < 2) thunk();
        else celebrate(box.current);
      }, ms),
    );
    timers.push(setTimeout(onDone, SLOT_STOPS[2] + 1400));
    return () => {
      clearTimeout(a);
      stops.forEach((stop) => stop());
      timers.forEach(clearTimeout);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [result.pickId]);

  const slots = result.slots!;
  const reelStyle = (i: number) => ({
    gap: CELL_GAP,
    transform: `translateY(${moving ? end : start}px)`,
    transition: moving ? `transform ${SLOT_STOPS[i]}ms ${SLOT_EASING[i]}` : "none",
  });
  const captions = [
    `${slots.genre.count.toLocaleString()} ${slots.genre.label} ${slots.genre.count === 1 ? "game" : "games"}`,
    `${slots.era.count.toLocaleString()} from the ${slots.era.label}`,
    result.game.name,
  ];
  return (
    <div className="slots" ref={box} aria-label="Three-reel slot">
      {[slots.genre.strip, slots.era.strip].map((labels, i) => (
        <div className="slot" key={i}>
          <div className="slot-window" style={{ height: WINDOW_H }}>
            <div className="slot-strip" ref={strips[i]} style={reelStyle(i)}>
              {labels.map((label, j) => (
                <div key={j} className={`slot-cell text${landed > i && j === result.pickIndex ? " won" : ""}`} style={{ height: CELL }}>
                  {label}
                </div>
              ))}
            </div>
          </div>
          <p className={`slot-caption${landed > i ? " shown" : ""}`}>{captions[i]}</p>
        </div>
      ))}
      <div className="slot">
        <div className="slot-window" style={{ height: WINDOW_H }}>
          <div className="slot-strip" ref={strips[2]} style={reelStyle(2)}>
            {result.reel.map((g, j) => {
              const src = imageUrl(g.appid, "capsule", g.img.capsule);
              return (
                <div key={j} className={`slot-cell${landed > 2 && j === result.pickIndex ? " won" : ""}`} style={{ height: CELL }}>
                  {src ? <img src={src} alt="" /> : <div className="placeholder">{g.name}</div>}
                </div>
              );
            })}
          </div>
        </div>
        <p className={`slot-caption${landed > 2 ? " shown" : ""}`}>{captions[2]}</p>
      </div>
    </div>
  );
}

const ROUND_NAMES: Record<number, string> = { 2: "Final", 4: "Semifinals", 8: "Quarterfinals", 16: "Round of 16" };

/**
 * Plays a bracket: two games at a time, "which would you rather play tonight?", until one
 * is left. Choices are a list of winners in match order, so Back just drops the last one.
 */
function BracketView({ bracket, onWinner, onCancel }: { bracket: Bracket; onWinner: (appid: number) => void; onCancel: () => void }) {
  const [winners, setWinners] = useState<number[]>([]);
  const box = useRef<HTMLElement>(null);
  const byId = useMemo(() => new Map(bracket.games.map((g) => [g.appid, g])), [bracket]);

  // Replay the winners to find the rounds so far and the match being played.
  const rounds: number[][] = [bracket.games.map((g) => g.appid)];
  let next: number[] = [];
  for (const w of winners) {
    next.push(w);
    if (next.length === rounds[rounds.length - 1].length / 2) {
      rounds.push(next);
      next = [];
    }
  }
  const current = rounds[rounds.length - 1];
  const done = current.length === 1;
  const a = done ? null : byId.get(current[next.length * 2])!;
  const b = done ? null : byId.get(current[next.length * 2 + 1])!;
  const decided = new Set(winners);

  const pick = (appid: number) => {
    tick(1.4);
    setWinners((w) => [...w, appid]);
  };
  useEffect(() => {
    if (done) onWinner(current[0]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [done]);
  useEffect(() => {
    box.current?.scrollIntoView({ behavior: reducedMotion() ? "auto" : "smooth", block: "start" });
  }, []);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (!a || !b || (e.target as HTMLElement).closest("input, select, textarea")) return;
      if (e.key === "ArrowLeft" || e.key === "1") pick(a.appid);
      else if (e.key === "ArrowRight" || e.key === "2") pick(b.appid);
      else if (e.key === "Backspace") setWinners((w) => w.slice(0, -1));
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  });

  const card = (g: BracketGame, side: string) => {
    const src = imageUrl(g.appid, "capsule", g.img.capsule);
    return (
      <button className="duel-card" onClick={() => pick(g.appid)} aria-label={`${g.name} (${side})`}>
        {src ? <img src={src} alt="" /> : <div className="placeholder">{g.name}</div>}
        <strong>{g.name}</strong>
        <span className="muted small">
          {[g.year, ...g.tags.slice(0, 3)].filter(Boolean).join(" · ")}
          {g.deckCompat ? ` · ${DECK_LABELS[g.deckCompat] ?? ""}` : ""}
        </span>
      </button>
    );
  };
  const size = current.length;
  return (
    <section className="bracket card" ref={box}>
      <header className="bracket-head">
        <div>
          <h2>{done ? "Winner" : ROUND_NAMES[size] ?? `Round of ${size}`}</h2>
          {!done && (
            <span className="muted small">
              Match {next.length + 1} of {size / 2} · which would you rather play tonight? (← or →)
            </span>
          )}
        </div>
        <div className="bracket-actions">
          <button className="secondary" onClick={() => setWinners((w) => w.slice(0, -1))} disabled={!winners.length || done}>
            Back
          </button>
          <button className="secondary" onClick={onCancel}>
            Stop
          </button>
        </div>
      </header>
      {a && b && (
        <div className="duel">
          {card(a, "left")}
          <span className="duel-vs">vs</span>
          {card(b, "right")}
        </div>
      )}
      <div className="bracket-road" aria-label="Bracket so far">
        {rounds.map((r, i) => (
          <div key={i} className="road-round">
            {r.map((id) => {
              const g = byId.get(id)!;
              const src = imageUrl(id, "capsule", g.img.capsule);
              const out = i < rounds.length - 1 ? !rounds[i + 1].includes(id) : false;
              const inPlay = i === rounds.length - 1 && a && b && (id === a.appid || id === b.appid);
              return (
                <span key={id} className={`road-game${out ? " out" : ""}${inPlay ? " live" : ""}${decided.has(id) && i === rounds.length - 1 ? " through" : ""}`} title={g.name}>
                  {src ? <img src={src} alt="" /> : g.name.slice(0, 2)}
                </span>
              );
            })}
          </div>
        ))}
      </div>
    </section>
  );
}

function TasteLine({ taste }: { taste: NonNullable<SpinResult["taste"]> }) {
  const list = (xs: string[]) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);
  const odds = taste.boost >= 1 ? `${taste.boost.toFixed(1)}× an average game's chance` : `${taste.boost.toFixed(1)}× an average game's chance, and it won anyway`;
  return (
    <>
      Leaning on your tier list: {odds}.
      {taste.liked.length > 0 && ` You rank ${list(taste.liked)} games high.`}
      {taste.boost < 1 && taste.disliked.length > 0 && ` ${list(taste.disliked)} usually land low for you.`}{" "}
    </>
  );
}

function Reveal({ result, detail, onChoose }: { result: SpinResult; detail: GameDetail | null; onChoose: (o: Outcome) => void }) {
  const g = result.game;
  const [heroBroken, setHeroBroken] = useState(false);
  const box = useRef<HTMLElement>(null);
  useEffect(() => {
    box.current?.scrollIntoView({ behavior: reducedMotion() ? "auto" : "smooth", block: "start" });
  }, [result.pickId]);
  const hero = imageUrl(g.appid, "hero", g.img.hero);
  return (
    <section className="reveal" ref={box}>
      <Link className="reveal-art" to={`/game/${g.appid}`} title={`${g.name}: game page`}>
        {hero && !heroBroken ? <img src={hero} alt="" onError={() => setHeroBroken(true)} /> : <div className="hero-blank" />}
        <div className="reveal-title">
          <span className="muted">Tonight you're playing</span>
          <h1>{g.name}</h1>
          {detail && detail.developers.length > 0 && <p className="muted">{detail.developers.join(" · ")}</p>}
        </div>
      </Link>
      <div className="reveal-body">
        {detail?.shortDescription && <p className="lead">{detail.shortDescription}</p>}
        {detail && quickFacts(detail) && <p className="quick-facts">{quickFacts(detail)}</p>}
        {detail && detail.tags.length > 0 && (
          <div className="chips">
            {detail.tags.slice(0, 8).map((t) => (
              <span key={t.id} className="chip">
                {t.name}
              </span>
            ))}
          </div>
        )}
        <div className="reveal-actions">
          <button className="play" onClick={() => onChoose("play")}>
            Play
          </button>
          <button className="secondary" onClick={() => onChoose("reroll")}>
            Reroll
          </button>
          <button className="secondary" onClick={() => onChoose("not_tonight")}>
            Not tonight
          </button>
          <button className="secondary danger" onClick={() => onChoose("never")}>
            Never
          </button>
          <Link className="link" to={`/game/${g.appid}`}>
            Game page
          </Link>
        </div>
        <p className="muted small">
          {result.bracketSize && <>Won a {result.bracketSize}-game bracket. </>}
          {result.taste && <TasteLine taste={result.taste} />}
          {result.slots && (
            <>
              {result.slots.genre.label} ({result.slots.genre.count.toLocaleString()} in the pool) → {result.slots.era.label} (
              {result.slots.era.count.toLocaleString()}) → this one.{" "}
            </>
          )}
          {result.seed ? (
            <>
              “{result.seed.phrase}” hashed to <code>{result.seed.digest}</code>, which rolled {result.seed.roll.toLocaleString()} of{" "}
              {result.poolSize.toLocaleString()}. Same word, same pool, same game.
            </>
          ) : (
            <>
              {result.bracketSize ? "Drawn" : "Picked"} from {result.poolSize.toLocaleString()} {result.poolSize === 1 ? "game" : "games"}.
            </>
          )}
        </p>
      </div>
    </section>
  );
}
