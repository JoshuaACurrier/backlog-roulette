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
} from "../api";
import { Link, useQueryState } from "../router";
import { SetupNotices } from "../SetupNotices";

const DEFAULTS = { tags: "", mode: "any", col: "", hidden: "0", vr: "0" };
/** "Exclude VR" sticks between visits: most nights there's no headset on. */
const VR_KEY = "br.excludeVr";
const CARD = 150;
const GAP = 12;
const STEP = CARD + GAP;
const SPIN_MS = 4200;

type Phase = "idle" | "spinning" | "revealed";

const reducedMotion = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;

export function SpinPage() {
  const [q, setQ] = useQueryState({ ...DEFAULTS, vr: localStorage.getItem(VR_KEY) ?? "0" });
  const filters: SpinFilters = useMemo(
    () => ({
      tags: q.tags ? q.tags.split(",").map(Number).filter(Boolean) : [],
      tagMode: q.mode === "all" ? "all" : "any",
      collection: q.col || undefined,
      includeHidden: q.hidden === "1",
      excludeVr: q.vr === "1",
    }),
    [q.tags, q.mode, q.col, q.hidden, q.vr],
  );
  const [seed, setSeed] = useState("");

  const [pool, setPool] = useState<PoolInfo | null>(null);
  const [collections, setCollections] = useState<CollectionSummary[]>([]);
  const [tagSearch, setTagSearch] = useState("");
  const [phase, setPhase] = useState<Phase>("idle");
  const [result, setResult] = useState<SpinResult | null>(null);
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
  }).toString();
  const refreshPool = () => getJson<PoolInfo>(`/api/pool?${poolQuery}`).then(setPool, (e: Error) => setError(e.message));
  useEffect(() => {
    void refreshPool();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [poolQuery]);

  const selected = new Set(filters.tags);
  const toggleTag = (id: number) => {
    const next = selected.has(id) ? filters.tags!.filter((t) => t !== id) : [...filters.tags!, id];
    setQ({ tags: next.join(",") });
  };
  const tagNames = new Map(pool?.tags.map((t) => [t.id, t.name]) ?? []);
  const shownTags = (pool?.tags ?? [])
    .filter((t) => !selected.has(t.id) && (!tagSearch || t.name.toLowerCase().includes(tagSearch.toLowerCase())))
    .slice(0, tagSearch ? 60 : 24);

  const doSpin = async (phrase = seed) => {
    setError(null);
    setNotice(null);
    setDetail(null);
    try {
      const r = await sendJson<SpinResult>("POST", "/api/spin", { ...filters, ...(phrase.trim() ? { seed: phrase } : {}) });
      getJson<GameDetail>(`/api/games/${r.game.appid}`).then(setDetail, () => {});
      setResult(r);
      setPhase(reducedMotion() ? "revealed" : "spinning");
    } catch (e) {
      setError((e as Error).message);
      setPhase("idle");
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

  const busy = phase === "spinning";
  return (
    <div className="spin-page">
      <SetupNotices where="spin" />
      <section className="spin-panel card">
        <div className="spin-filters">
          <select value={q.col} onChange={(e) => setQ({ col: e.target.value })} aria-label="Collection" disabled={busy}>
            <option value="">From the whole backlog</option>
            {collections
              .filter((c) => c.id !== "hidden")
              .map((c) => (
                <option key={c.id} value={c.id}>
                  Only {c.name}
                </option>
              ))}
          </select>
          <label>
            <input type="checkbox" checked={filters.includeHidden} onChange={(e) => setQ({ hidden: e.target.checked ? "1" : "0" })} disabled={busy} />{" "}
            Include hidden
          </label>
          <label title="Leaves out games that need a headset. Games where VR is optional stay in.">
            <input
              type="checkbox"
              checked={filters.excludeVr}
              onChange={(e) => {
                localStorage.setItem(VR_KEY, e.target.checked ? "1" : "0");
                setQ({ vr: e.target.checked ? "1" : "0" });
              }}
              disabled={busy}
            />{" "}
            Exclude VR
          </label>
        </div>

        <div className="tag-picker">
          <div className="chips">
            {filters.tags!.map((id) => (
              <button key={id} className="chip on" onClick={() => toggleTag(id)} disabled={busy}>
                {tagNames.get(id) ?? `Tag ${id}`} ×
              </button>
            ))}
            {filters.tags!.length > 1 && (
              <div className="segmented small" role="group" aria-label="Tag match">
                <button className={filters.tagMode === "any" ? "on" : ""} onClick={() => setQ({ mode: "any" })}>
                  Any of these
                </button>
                <button className={filters.tagMode === "all" ? "on" : ""} onClick={() => setQ({ mode: "all" })}>
                  All of these
                </button>
              </div>
            )}
          </div>
          <input type="search" placeholder="Find a tag" value={tagSearch} onChange={(e) => setTagSearch(e.target.value)} aria-label="Find a tag" />
          <div className="chips">
            {shownTags.map((t) => (
              <button key={t.id} className="chip" onClick={() => toggleTag(t.id)} disabled={busy}>
                {t.name} <span className="muted">{t.count}</span>
              </button>
            ))}
          </div>
        </div>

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
            {busy ? "Spinning…" : "Spin"}
          </button>
          <span className="muted">
            {pool ? `${pool.count.toLocaleString()} ${pool.count === 1 ? "game" : "games"} in the pool` : "…"}
            {pool && pool.skippedExclusions.length > 0 && ` · couldn't apply: ${pool.skippedExclusions.join(", ")}`}
          </span>
        </div>
        {error && <p className="bad">{error}</p>}
        {notice && <p className="good">{notice}</p>}
      </section>

      {result && phase === "spinning" && <Reel reel={result.reel} pickIndex={result.pickIndex} onDone={() => setPhase("revealed")} />}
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
    // Two frames so the start position paints before the transition begins.
    const a = requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        setMoving(true);
        setOffset(center - pickIndex * STEP + jitter);
      }),
    );
    const land = setTimeout(() => setLanded(true), SPIN_MS);
    const done = setTimeout(onDone, SPIN_MS + 700);
    return () => {
      cancelAnimationFrame(a);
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
          {result.seed ? (
            <>
              “{result.seed.phrase}” hashed to <code>{result.seed.digest}</code>, which rolled {result.seed.roll.toLocaleString()} of{" "}
              {result.poolSize.toLocaleString()}. Same word, same pool, same game.
            </>
          ) : (
            <>
              Picked from {result.poolSize.toLocaleString()} {result.poolSize === 1 ? "game" : "games"}.
            </>
          )}
        </p>
      </div>
    </section>
  );
}
