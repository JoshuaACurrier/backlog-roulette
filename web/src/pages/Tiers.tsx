import { useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import {
  formatPlaytime,
  getJson,
  imageUrl,
  isPlayable,
  saveTier,
  TIER_BY_ID,
  TIERS,
  type Library,
  type LibraryGame,
  type Tier,
  type TierEntry,
} from "../api";
import { Link, useLocation } from "../router";
import { loadLibrary } from "./Library";

/**
 * The tier list. Each tier row shows its newest games, as many as fit on one line, and a
 * "+N" tile that opens the whole tier. Unranked games wait in the tray beside it.
 * Mouse: drag a game onto a tier (or back to the tray to take it off). Click or tap: a
 * picker with the tiers, which is also the way in on touch screens and keyboards.
 */

const TILE_W = 60;
const TILE_GAP = 8;
const ROW_PAD = 8;
const TRAY_PAGE = 60;

type TraySort = "recent" | "most" | "name";
type FullSort = "newest" | "name" | "most";

const norm = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

export function TiersPage() {
  const { query } = useLocation();
  const focusId = Number(query.get("game")) || null;
  const [lib, setLib] = useState<Library | null>(null);
  const [placed, setPlaced] = useState<Map<number, TierEntry> | null>(null);
  const [search, setSearch] = useState("");
  const [traySort, setTraySort] = useState<TraySort>("recent");
  const [trayLimit, setTrayLimit] = useState(TRAY_PAGE);
  const [picker, setPicker] = useState<number | null>(null);
  const [openTier, setOpenTier] = useState<Tier | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadTiers = () =>
    getJson<{ entries: TierEntry[] }>("/api/tiers").then(
      (r) => setPlaced(new Map(r.entries.map((e) => [e.appid, e]))),
      (e: Error) => setError(e.message),
    );
  useEffect(() => {
    loadLibrary().then(setLib, (e: Error) => setError(e.message));
    void loadTiers();
  }, []);

  const games = useMemo(() => new Map(lib?.games.map((g) => [g.appid, g]) ?? []), [lib]);

  const move = (appid: number, tier: Tier | null) => {
    const before = placed?.get(appid);
    if ((before?.tier ?? null) === tier) return;
    setError(null);
    setPlaced((p) => {
      const next = new Map(p);
      if (tier) next.set(appid, { appid, tier, placedAt: Math.floor(Date.now() / 1000) });
      else next.delete(appid);
      return next;
    });
    saveTier(appid, tier).catch((e: Error) => {
      setError(`Couldn't save: ${e.message}`);
      void loadTiers();
    });
  };

  const drag = useDragDrop((appid, target) => move(appid, target === "tray" ? null : (target as Tier)));

  const byTier = useMemo(() => {
    const m = new Map<Tier, LibraryGame[]>(TIERS.map((t) => [t.id, []]));
    const entries = [...(placed?.values() ?? [])].sort((a, b) => b.placedAt - a.placedAt);
    for (const e of entries) {
      const g = games.get(e.appid);
      if (g) m.get(e.tier)?.push(g);
    }
    return m;
  }, [placed, games]);

  const tray = useMemo(() => {
    if (!lib || !placed) return [];
    const q = norm(search);
    let list: LibraryGame[];
    if (q) {
      list = lib.games.filter((g) => norm(g.name).includes(q));
      list.sort((a, b) => Number(norm(b.name).startsWith(q)) - Number(norm(a.name).startsWith(q)) || a.name.localeCompare(b.name));
    } else {
      list = lib.games.filter((g) => isPlayable(g) && !placed.has(g.appid));
      if (traySort === "recent") list.sort((a, b) => (b.lastPlayed ?? 0) - (a.lastPlayed ?? 0) || b.playtime - a.playtime);
      else if (traySort === "most") list.sort((a, b) => b.playtime - a.playtime);
      else list.sort((a, b) => a.name.localeCompare(b.name));
    }
    const focus = focusId ? games.get(focusId) : undefined;
    if (focus) list = [focus, ...list.filter((g) => g.appid !== focus.appid)];
    return list;
  }, [lib, placed, search, traySort, focusId, games]);

  if (error && !lib) return <p className="bad">{error}</p>;
  if (!lib || !placed) return <p className="muted">Loading…</p>;

  const ranked = [...placed.keys()].filter((id) => games.has(id)).length;
  const card = (g: LibraryGame, opts: { draggable?: boolean; badge?: boolean } = {}) => (
    <TierCard
      key={g.appid}
      game={g}
      focus={g.appid === focusId}
      lifted={drag.state?.appid === g.appid}
      badge={opts.badge ? (placed.get(g.appid)?.tier ?? null) : null}
      onPointerDown={opts.draggable === false ? undefined : drag.start(g.appid)}
      onClick={() => !drag.consumeClick() && setPicker(g.appid)}
    />
  );

  return (
    <div className={`tiers-page${drag.state ? " dragging" : ""}`}>
      <section className="tier-board">
        <div className="tier-head">
          <h2>Tier list</h2>
          <span className="muted small">
            {ranked.toLocaleString()} ranked · drag a game onto a tier, or click it to choose
          </span>
        </div>
        {error && <p className="bad">{error}</p>}
        <div className="tier-rows">
          {TIERS.map((t) => (
            <TierRow
              key={t.id}
              tier={t.id}
              games={byTier.get(t.id)!}
              over={drag.state?.over === t.id}
              renderCard={(g) => card(g)}
              onOpen={() => setOpenTier(t.id)}
            />
          ))}
        </div>
      </section>

      <aside className={`tray card${drag.state?.over === "tray" ? " over" : ""}`} data-drop="tray">
        <input
          type="search"
          placeholder="Search your library"
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
            setTrayLimit(TRAY_PAGE);
          }}
          aria-label="Search games to rank"
        />
        {!search && (
          <div className="tray-sort">
            <span className="muted small">Not ranked yet</span>
            <select value={traySort} onChange={(e) => setTraySort(e.target.value as TraySort)} aria-label="Sort">
              <option value="recent">Recently played</option>
              <option value="most">Most played</option>
              <option value="name">A–Z</option>
            </select>
          </div>
        )}
        {drag.state && placed.has(drag.state.appid) && <p className="tray-drop-hint">Drop here to take it off the list</p>}
        <div className="tray-list">
          {tray.slice(0, trayLimit).map((g) => card(g, { badge: true }))}
          {!tray.length && <p className="muted small">{search ? "No games match." : "Everything is ranked. Impressive."}</p>}
        </div>
        {tray.length > trayLimit && (
          <button className="secondary" onClick={() => setTrayLimit((n) => n + TRAY_PAGE)}>
            Show more ({(tray.length - trayLimit).toLocaleString()} left)
          </button>
        )}
      </aside>

      {drag.state && <DragGhost game={games.get(drag.state.appid)} x={drag.state.x} y={drag.state.y} />}

      {openTier && (
        <FullTier tier={openTier} games={byTier.get(openTier)!} renderCard={(g) => card(g, { draggable: false })} onClose={() => setOpenTier(null)} />
      )}
      {picker !== null && games.get(picker) && (
        <PickerModal game={games.get(picker)!} current={placed.get(picker)?.tier ?? null} onPick={(t) => move(picker, t)} onClose={() => setPicker(null)} />
      )}
    </div>
  );
}

// --- Rows and cards ---

function TierRow({
  tier,
  games,
  over,
  renderCard,
  onOpen,
}: {
  tier: Tier;
  games: LibraryGame[];
  over: boolean;
  renderCard: (g: LibraryGame) => ReactNode;
  onOpen: () => void;
}) {
  const t = TIER_BY_ID.get(tier)!;
  const box = useRef<HTMLDivElement>(null);
  const [cols, setCols] = useState(10);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const measure = () => setCols(Math.max(2, Math.floor((el.clientWidth - 2 * ROW_PAD + TILE_GAP) / (TILE_W + TILE_GAP))));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const overflow = games.length > cols;
  const shown = overflow ? games.slice(0, cols - 1) : games;

  return (
    <div className={`tier-row${over ? " over" : ""}`} data-drop={tier}>
      <button
        className={`tier-label${t.label.length > 2 ? " long" : ""}`}
        style={{ background: t.color, color: t.ink }}
        onClick={onOpen}
        title={`See all of ${t.label}`}
      >
        {t.label}
        {games.length > 0 && <span className="tier-count">{games.length.toLocaleString()}</span>}
      </button>
      <div className="tier-cards" ref={box}>
        {shown.map(renderCard)}
        {overflow && (
          <button className="tier-more" onClick={onOpen} title={`See all ${games.length} in ${t.label}`}>
            +{(games.length - shown.length).toLocaleString()}
          </button>
        )}
        {!games.length && <span className="muted small tier-empty">Drop games here</span>}
      </div>
    </div>
  );
}

function TierCard({
  game,
  focus,
  lifted,
  badge,
  onPointerDown,
  onClick,
}: {
  game: LibraryGame;
  focus: boolean;
  lifted: boolean;
  badge: Tier | null;
  onPointerDown?: (e: ReactPointerEvent) => void;
  onClick: () => void;
}) {
  const src = imageUrl(game.appid, "capsule", game.img.capsule);
  const b = badge ? TIER_BY_ID.get(badge) : null;
  return (
    <button
      className={`tier-card${focus ? " focus" : ""}${lifted ? " lifted" : ""}`}
      onPointerDown={onPointerDown}
      onClick={onClick}
      title={game.name}
    >
      {src ? <img src={src} alt={game.name} loading="lazy" draggable={false} /> : <span className="placeholder">{game.name}</span>}
      {b && (
        <span className="tier-badge" style={{ background: b.color, color: b.ink }}>
          {b.id === "never" ? "✕" : b.label}
        </span>
      )}
    </button>
  );
}

function DragGhost({ game, x, y }: { game: LibraryGame | undefined; x: number; y: number }) {
  if (!game) return null;
  const src = imageUrl(game.appid, "capsule", game.img.capsule);
  return (
    <div className="drag-ghost" style={{ transform: `translate(${x - TILE_W / 2}px, ${y - TILE_W * 0.75}px)` }}>
      {src ? <img src={src} alt="" /> : <span className="placeholder">{game.name}</span>}
    </div>
  );
}

// --- Dragging (mouse and pen; touch uses the picker) ---

interface DragState {
  appid: number;
  x: number;
  y: number;
  /** The drop target under the pointer: a tier id or "tray". */
  over: string | null;
}

function useDragDrop(onDrop: (appid: number, target: string) => void) {
  const [state, setState] = useState<DragState | null>(null);
  const dragged = useRef(false);
  const dropRef = useRef(onDrop);
  dropRef.current = onDrop;

  const start = (appid: number) => (e: ReactPointerEvent) => {
    if (e.pointerType === "touch" || e.button !== 0) return;
    const sx = e.clientX;
    const sy = e.clientY;
    dragged.current = false;
    let over: string | null = null;
    const move = (ev: PointerEvent) => {
      if (!dragged.current && Math.hypot(ev.clientX - sx, ev.clientY - sy) < 6) return;
      dragged.current = true;
      ev.preventDefault();
      const el = document.elementFromPoint(ev.clientX, ev.clientY)?.closest<HTMLElement>("[data-drop]");
      over = el?.dataset.drop ?? null;
      setState({ appid, x: ev.clientX, y: ev.clientY, over });
      if (ev.clientY < 80) window.scrollBy(0, -16);
      else if (ev.clientY > window.innerHeight - 50) window.scrollBy(0, 16);
    };
    const end = (drop: boolean) => () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      if (drop && dragged.current && over) dropRef.current(appid, over);
      setState(null);
      // A click can follow this pointerup (dropped back on the card); after that, clicks count again.
      setTimeout(() => (dragged.current = false), 0);
    };
    const up = end(true);
    const cancel = end(false);
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
  };

  /** True (once) when the click that follows a drag should be ignored. */
  const consumeClick = () => {
    const was = dragged.current;
    dragged.current = false;
    return was;
  };

  return { state, start, consumeClick };
}

// --- Dialogs ---

function Modal({ title, onClose, wide, children }: { title: ReactNode; onClose: () => void; wide?: boolean; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
  }, []);
  return (
    <dialog
      ref={ref}
      className={`modal${wide ? " wide" : ""}`}
      onClose={onClose}
      onClick={(e) => e.target === ref.current && ref.current.close()}
    >
      <div className="modal-body">
        <header>
          <h3>{title}</h3>
          <button className="modal-x" onClick={() => ref.current?.close()} aria-label="Close">
            ×
          </button>
        </header>
        {children}
      </div>
    </dialog>
  );
}

/** Tier buttons: the current one is lit; "Off the list" takes the game off. */
export function TierButtons({ current, onPick }: { current: Tier | null; onPick: (t: Tier | null) => void }) {
  return (
    <div className="tier-buttons" role="group" aria-label="Tier">
      {TIERS.map((t) => (
        <button
          key={t.id}
          className={current === t.id ? "on" : ""}
          style={{ background: t.color, color: t.ink }}
          aria-pressed={current === t.id}
          onClick={() => onPick(t.id)}
        >
          {t.label}
        </button>
      ))}
      {current && (
        <button className="secondary off" onClick={() => onPick(null)}>
          Off the list
        </button>
      )}
    </div>
  );
}

function PickerModal({
  game,
  current,
  onPick,
  onClose,
}: {
  game: LibraryGame;
  current: Tier | null;
  onPick: (t: Tier | null) => void;
  onClose: () => void;
}) {
  const header = imageUrl(game.appid, "header", game.img.header);
  return (
    <Modal title={game.name} onClose={onClose}>
      {header && (
        <Link to={`/game/${game.appid}`} title={`${game.name}: game page`}>
          <img className="picker-art" src={header} alt="" />
        </Link>
      )}
      <p className="muted small">
        {formatPlaytime(game.playtime)} · <Link to={`/game/${game.appid}`}>Game page</Link>
      </p>
      <TierButtons
        current={current}
        onPick={(t) => {
          onPick(t);
          onClose();
        }}
      />
    </Modal>
  );
}

function FullTier({
  tier,
  games,
  renderCard,
  onClose,
}: {
  tier: Tier;
  games: LibraryGame[];
  renderCard: (g: LibraryGame) => ReactNode;
  onClose: () => void;
}) {
  const t = TIER_BY_ID.get(tier)!;
  const [q, setQ] = useState("");
  const [sort, setSort] = useState<FullSort>("newest");
  const list = useMemo(() => {
    const n = norm(q);
    const l = n ? games.filter((g) => norm(g.name).includes(n)) : [...games];
    if (sort === "name") l.sort((a, b) => a.name.localeCompare(b.name));
    else if (sort === "most") l.sort((a, b) => b.playtime - a.playtime);
    return l;
  }, [games, q, sort]);
  return (
    <Modal
      wide
      onClose={onClose}
      title={
        <>
          <span className="tier-chip" style={{ background: t.color, color: t.ink }}>
            {t.label}
          </span>{" "}
          {games.length.toLocaleString()} {games.length === 1 ? "game" : "games"}
        </>
      }
    >
      <div className="full-tier-tools">
        <input type="search" placeholder="Search this tier" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search this tier" />
        <select value={sort} onChange={(e) => setSort(e.target.value as FullSort)} aria-label="Sort">
          <option value="newest">Newest first</option>
          <option value="name">A–Z</option>
          <option value="most">Most played</option>
        </select>
      </div>
      <p className="muted small">Click a game to move it.</p>
      <div className="full-tier-grid">{list.length ? list.map(renderCard) : <p className="muted">Nothing here yet.</p>}</div>
    </Modal>
  );
}
