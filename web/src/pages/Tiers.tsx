import { useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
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
import { renderTierImage } from "../tierImage";
import { answer, placeBefore, probe, questionsLeft, startSearch, tierChoices, undo, type Search } from "../quickRank";

/**
 * The tier list. Each tier row shows the top of the tier, as many games as fit on one
 * line, and a "+N" tile that opens the whole tier. Unranked games wait in the tray beside it.
 * Mouse and pen: drag a game into a tier at the spot you want (an accent line shows where),
 * or back to the tray to take it off. Click or tap: a picker with the tiers, which is also
 * the way in on touch screens and keyboards. In the whole-tier window, "Your order" can be
 * rearranged by dragging too.
 */

const TILE_W = 60;
const TILE_GAP = 8;
const ROW_PAD = 8;
const TRAY_PAGE = 60;

type TraySort = "recent" | "most" | "name";
type FullSort = "order" | "recent" | "name" | "most";

const norm = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

const byPosition = (a: TierEntry, b: TierEntry) => a.position - b.position || a.appid - b.appid;

/** The tier's order (app IDs) after placing a game: before another, at the end (null), or at the front. */
function placeIn(entries: Map<number, TierEntry>, appid: number, tier: Tier, before: number | null | undefined): number[] {
  const order = [...entries.values()]
    .filter((e) => e.tier === tier && e.appid !== appid)
    .sort(byPosition)
    .map((e) => e.appid);
  const at = before === undefined ? 0 : before === null || !order.includes(before) ? order.length : order.indexOf(before);
  order.splice(at, 0, appid);
  return order;
}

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
  /** Games queued for this-or-that ranking, or null when it isn't open. */
  const [quick, setQuick] = useState<number[] | null>(null);
  const [sharing, setSharing] = useState(false);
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

  /** Moves a game (null: off the list). before as in placeIn; left out, the front, and no change if the tier is the same. */
  const move = (appid: number, tier: Tier | null, before?: number | null) => {
    if (!placed) return;
    const current = placed.get(appid);
    if (!tier) {
      if (!current) return;
    } else if (current?.tier === tier) {
      if (before === undefined) return;
      const was = [...placed.values()].filter((e) => e.tier === tier).sort(byPosition).map((e) => e.appid);
      if (placeIn(placed, appid, tier, before).join() === was.join()) return;
    }
    setError(null);
    setPlaced((p) => {
      const next = new Map(p);
      if (!tier) {
        next.delete(appid);
        return next;
      }
      const prev = p?.get(appid);
      const order = placeIn(next, appid, tier, before);
      next.set(appid, { appid, tier, placedAt: prev?.tier === tier ? prev.placedAt : Math.floor(Date.now() / 1000), position: 0 });
      order.forEach((id, i) => next.set(id, { ...next.get(id)!, position: i }));
      return next;
    });
    saveTier(appid, tier, before).catch((e: Error) => {
      setError(`Couldn't save: ${e.message}`);
      void loadTiers();
    });
  };

  const drag = useDragDrop((appid, target, before) => (target === "tray" ? move(appid, null) : move(appid, target as Tier, before ?? null)));

  const byTier = useMemo(() => {
    const m = new Map<Tier, LibraryGame[]>(TIERS.map((t) => [t.id, []]));
    for (const e of [...(placed?.values() ?? [])].sort(byPosition)) {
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
  const marker = (zone: string, appid: number) => drag.state?.over === zone && drag.state.before === appid;
  const card = (g: LibraryGame, opts: { draggable?: boolean; badge?: boolean; zone?: string } = {}) => (
    <TierCard
      key={g.appid}
      game={g}
      focus={g.appid === focusId}
      lifted={drag.state?.appid === g.appid}
      insertBefore={opts.zone ? marker(opts.zone, g.appid) : false}
      badge={opts.badge ? (placed.get(g.appid)?.tier ?? null) : null}
      onPointerDown={opts.draggable === false ? undefined : drag.start(g.appid)}
      onClick={() => !drag.consumeClick() && setPicker(g.appid)}
    />
  );
  const pickerTier = picker !== null ? (placed.get(picker)?.tier ?? null) : null;
  // Played games not ranked yet, most recently played first (the focused game leads).
  const quickQueue = lib.games
    .filter((g) => isPlayable(g) && !placed.has(g.appid) && g.playtime > 0)
    .sort((a, b) => (b.lastPlayed ?? 0) - (a.lastPlayed ?? 0) || b.playtime - a.playtime)
    .map((g) => g.appid);
  if (focusId && !placed.has(focusId) && games.has(focusId)) quickQueue.splice(0, quickQueue.length, focusId, ...quickQueue.filter((id) => id !== focusId));
  const pickerOrder = pickerTier ? byTier.get(pickerTier)!.map((g) => g.appid) : [];

  return (
    <div className={`tiers-page${drag.state ? " dragging" : ""}`}>
      <section className="tier-board">
        <div className="tier-head">
          <h2>Tier list</h2>
          <span className="muted small">
            {ranked.toLocaleString()} ranked · drag a game into a tier where you want it, or click it to choose
          </span>
          <button
            className="secondary quick-rank-open"
            onClick={() => setQuick(quickQueue)}
            disabled={!quickQueue.length}
            title="Answer which of two games is better until each unranked game finds its spot. Recently played games first."
          >
            Quick rank{quickQueue.length ? ` (${quickQueue.length.toLocaleString()})` : ""}
          </button>
          <button className="secondary" onClick={() => setSharing(true)} disabled={!ranked}>
            Share image
          </button>
        </div>
        {error && <p className="bad">{error}</p>}
        <div className="tier-rows">
          {TIERS.map((t) => (
            <TierRow
              key={t.id}
              tier={t.id}
              games={byTier.get(t.id)!}
              over={drag.state?.over === t.id}
              insertAt={drag.state?.over === t.id ? drag.state.before : undefined}
              renderCard={(g) => card(g, { zone: t.id })}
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

      {drag.state && <DragGhost game={games.get(drag.state.appid)} x={drag.state.x} y={drag.state.y} host={drag.state.host} />}

      {openTier && (
        <FullTier
          tier={openTier}
          games={byTier.get(openTier)!}
          over={drag.state?.over === openTier}
          insertEnd={drag.state?.over === openTier && drag.state.before === null}
          placedAt={(id) => placed.get(id)?.placedAt ?? 0}
          renderCard={(g, draggable) => card(g, { draggable, zone: openTier })}
          onClose={() => setOpenTier(null)}
        />
      )}
      {picker !== null && games.get(picker) && (
        <PickerModal
          game={games.get(picker)!}
          current={pickerTier}
          canMoveUp={pickerOrder[0] !== picker}
          canMoveDown={pickerOrder.at(-1) !== picker}
          onPick={(t) => move(picker, t)}
          onMove={(where) =>
            pickerTier && move(picker, pickerTier, where === "top" ? (pickerOrder.find((id) => id !== picker) ?? null) : null)
          }
          onCompare={() => setQuick([picker])}
          onClose={() => setPicker(null)}
        />
      )}
      {sharing && <ShareImage byTier={byTier} onClose={() => setSharing(false)} />}
      {quick && (
        <QuickRank
          queue={quick}
          games={games}
          placed={placed}
          onPlace={(appid, tier, before) => move(appid, tier, before)}
          onClose={() => setQuick(null)}
        />
      )}
    </div>
  );
}

// --- Rows and cards ---

function TierRow({
  tier,
  games,
  over,
  insertAt,
  renderCard,
  onOpen,
}: {
  tier: Tier;
  games: LibraryGame[];
  over: boolean;
  /** The drop marker while dragging over this row: before a game, or at the end (null). */
  insertAt: number | null | undefined;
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
  // Dropping past the last game shown puts it before the first one hidden.
  const firstHidden = overflow ? games[shown.length].appid : null;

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
      <div
        className={`tier-cards${over && insertAt === null ? " insert-end" : ""}`}
        ref={box}
        data-tail={firstHidden ?? ""}
      >
        {shown.map(renderCard)}
        {overflow && (
          <button
            className={`tier-more${over && insertAt === firstHidden ? " insert-before" : ""}`}
            data-slot={firstHidden!}
            onClick={onOpen}
            title={`See all ${games.length} in ${t.label}`}
          >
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
  insertBefore,
  badge,
  onPointerDown,
  onClick,
}: {
  game: LibraryGame;
  focus: boolean;
  lifted: boolean;
  insertBefore: boolean;
  badge: Tier | null;
  onPointerDown?: (e: ReactPointerEvent) => void;
  onClick: () => void;
}) {
  const src = imageUrl(game.appid, "capsule", game.img.capsule);
  const b = badge ? TIER_BY_ID.get(badge) : null;
  return (
    <button
      className={`tier-card${focus ? " focus" : ""}${lifted ? " lifted" : ""}${insertBefore ? " insert-before" : ""}`}
      data-slot={game.appid}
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

function DragGhost({ game, x, y, host }: { game: LibraryGame | undefined; x: number; y: number; host: Element }) {
  if (!game) return null;
  const src = imageUrl(game.appid, "capsule", game.img.capsule);
  // Inside an open dialog the ghost must live in the dialog, or the backdrop covers it.
  return createPortal(
    <div className="drag-ghost" style={{ transform: `translate(${x - TILE_W / 2}px, ${y - TILE_W * 0.75}px)` }}>
      {src ? <img src={src} alt="" /> : <span className="placeholder">{game.name}</span>}
    </div>,
    host,
  );
}

// --- Dragging (mouse and pen; touch uses the picker) ---

interface DragState {
  appid: number;
  x: number;
  y: number;
  /** The drop target under the pointer: a tier id or "tray". */
  over: string | null;
  /** In a tier: the game to land in front of, or null for the end. */
  before?: number | null;
  /** Where the ghost is drawn: the page, or the dialog the drag started in. */
  host: Element;
}

/** What's under the pointer: the drop zone, and in a tier, which game the drop would land before. */
function dropPoint(x: number, y: number, dragged: number): { over: string | null; before?: number | null } {
  const el = document.elementFromPoint(x, y);
  const zone = el?.closest<HTMLElement>("[data-drop]");
  if (!el || !zone) return { over: null };
  const over = zone.dataset.drop!;
  if (over === "tray") return { over };
  const slots = [...zone.querySelectorAll<HTMLElement>("[data-slot]")];
  const hit = el.closest<HTMLElement>("[data-slot]");
  let from: number;
  if (el.closest(".tier-label")) from = 0;
  else if (hit && zone.contains(hit)) {
    const r = hit.getBoundingClientRect();
    from = slots.indexOf(hit) + (x > r.left + r.width / 2 ? 1 : 0);
  } else from = slots.length;
  for (let i = from; i < slots.length; i++) {
    const id = Number(slots[i].dataset.slot);
    if (id !== dragged) return { over, before: id };
  }
  const tail = zone.querySelector<HTMLElement>("[data-tail]")?.dataset.tail ?? zone.dataset.tail;
  return { over, before: tail ? Number(tail) : null };
}

function useDragDrop(onDrop: (appid: number, target: string, before: number | null | undefined) => void) {
  const [state, setState] = useState<DragState | null>(null);
  const dragged = useRef(false);
  const dropRef = useRef(onDrop);
  dropRef.current = onDrop;

  const start = (appid: number) => (e: ReactPointerEvent) => {
    if (e.pointerType === "touch" || e.button !== 0) return;
    const sx = e.clientX;
    const sy = e.clientY;
    const dialog = (e.currentTarget as HTMLElement).closest("dialog");
    const host: Element = dialog ?? document.body;
    const scroller = dialog?.querySelector<HTMLElement>(".full-tier-grid") ?? null;
    dragged.current = false;
    let point: { over: string | null; before?: number | null } = { over: null };
    const move = (ev: PointerEvent) => {
      if (!dragged.current && Math.hypot(ev.clientX - sx, ev.clientY - sy) < 6) return;
      dragged.current = true;
      ev.preventDefault();
      point = dropPoint(ev.clientX, ev.clientY, appid);
      setState({ appid, x: ev.clientX, y: ev.clientY, host, ...point });
      if (scroller) {
        const r = scroller.getBoundingClientRect();
        if (ev.clientY < r.top + 36) scroller.scrollBy(0, -14);
        else if (ev.clientY > r.bottom - 36) scroller.scrollBy(0, 14);
      } else if (ev.clientY < 80) window.scrollBy(0, -16);
      else if (ev.clientY > window.innerHeight - 50) window.scrollBy(0, 16);
    };
    const end = (drop: boolean) => () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      if (drop && dragged.current && point.over) dropRef.current(appid, point.over, point.before);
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
  canMoveUp,
  canMoveDown,
  onPick,
  onMove,
  onCompare,
  onClose,
}: {
  game: LibraryGame;
  current: Tier | null;
  canMoveUp: boolean;
  canMoveDown: boolean;
  onPick: (t: Tier | null) => void;
  onMove: (where: "top" | "end") => void;
  onCompare: () => void;
  onClose: () => void;
}) {
  const header = imageUrl(game.appid, "header", game.img.header);
  const done = (f: () => void) => () => {
    f();
    onClose();
  };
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
      {current && (canMoveUp || canMoveDown) && (
        <div className="picker-move">
          <button className="secondary" disabled={!canMoveUp} onClick={done(() => onMove("top"))}>
            Move to the top of {TIER_BY_ID.get(current)!.label}
          </button>
          <button className="secondary" disabled={!canMoveDown} onClick={done(() => onMove("end"))}>
            Move to the end
          </button>
        </div>
      )}
      <p className="picker-compare">
        <button className="link" onClick={onCompare}>
          {current ? "Re-rank" : "Rank"} it by comparing with games you've ranked
        </button>
      </p>
    </Modal>
  );
}

// --- Share image ---

type ShareSize = "top" | "all";

/** The tier list as a picture: preview, then download, copy or share. */
function ShareImage({ byTier, onClose }: { byTier: Map<Tier, LibraryGame[]>; onClose: () => void }) {
  const [size, setSize] = useState<ShareSize>("top");
  const [withNever, setWithNever] = useState(true);
  const [png, setPng] = useState<{ url: string; blob: Blob } | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const TOP = 10;

  useEffect(() => {
    let cancelled = false;
    setPng(null);
    // Never again only when asked for and not empty; S to F always, even empty, like a real board.
    const rows = TIERS.filter((t) => t.id !== "never" || (withNever && (byTier.get("never")?.length ?? 0) > 0)).map((t) => {
      const games = byTier.get(t.id) ?? [];
      const shown = size === "top" ? games.slice(0, TOP) : games;
      return {
        label: t.label,
        color: t.color,
        ink: t.ink,
        total: games.length,
        games: shown.map((g) => ({ name: g.name, src: imageUrl(g.appid, "capsule", g.img.capsule) })),
      };
    });
    const total = TIERS.reduce((n, t) => n + (byTier.get(t.id)?.length ?? 0), 0);
    const date = new Date().toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
    renderTierImage(rows, {
      title: "My tier list",
      subtitle: `${total.toLocaleString()} games ranked${size === "top" ? ` · top ${TOP} of each tier` : ""} · ${date}`,
      columns: size === "top" ? TOP + 1 : 12,
    }).then((canvas) =>
      canvas.toBlob((blob) => {
        if (!blob || cancelled) return;
        setPng({ url: URL.createObjectURL(blob), blob });
      }, "image/png"),
    );
    return () => {
      cancelled = true;
    };
  }, [size, withNever, byTier]);
  // Each preview's object URL is freed when the next replaces it, or on close.
  useEffect(
    () => () => {
      if (png) URL.revokeObjectURL(png.url);
    },
    [png],
  );

  const file = png ? new File([png.blob], "tier-list.png", { type: "image/png" }) : null;
  const canShare = !!file && typeof navigator.canShare === "function" && navigator.canShare({ files: [file] });
  const copy = async () => {
    if (!png) return;
    try {
      await navigator.clipboard.write([new ClipboardItem({ "image/png": png.blob })]);
      setNote("Copied. Paste it into a chat.");
    } catch {
      setNote("This browser won't copy images; use Download instead.");
    }
  };
  return (
    <Modal title="Share your tier list" onClose={onClose} wide>
      <div className="share-options">
        <div className="segmented small" role="group" aria-label="How much">
          <button className={size === "top" ? "on" : ""} onClick={() => setSize("top")}>
            Top {TOP} of each tier
          </button>
          <button className={size === "all" ? "on" : ""} onClick={() => setSize("all")}>
            Every ranked game
          </button>
        </div>
        <label>
          <input type="checkbox" checked={withNever} onChange={(e) => setWithNever(e.target.checked)} /> Include Never again
        </label>
      </div>
      <div className="share-preview">{png ? <img src={png.url} alt="Your tier list as an image" /> : <p className="muted">Drawing…</p>}</div>
      <div className="share-actions">
        <a className={`button${png ? "" : " disabled"}`} href={png?.url} download="tier-list.png" aria-disabled={!png}>
          Download PNG
        </a>
        {typeof ClipboardItem !== "undefined" && (
          <button className="secondary" onClick={() => void copy()} disabled={!png}>
            Copy image
          </button>
        )}
        {canShare && (
          <button className="secondary" onClick={() => void navigator.share({ files: [file!], title: "My tier list" }).catch(() => {})}>
            Share…
          </button>
        )}
        {note && <span className="muted small">{note}</span>}
      </div>
    </Modal>
  );
}

// --- This or that ---

/** Tiers this-or-that can place into: Never again stays a deliberate choice. */
const QUICK_TIERS = TIERS.filter((t) => t.id !== "never").map((t) => t.id);

/**
 * This-or-that ranking: for each queued game, "which is better?" against games already
 * ranked, halving the range each time, then the tier when the spot sits between tiers.
 */
function QuickRank({
  queue,
  games,
  placed,
  onPlace,
  onClose,
}: {
  queue: number[];
  games: Map<number, LibraryGame>;
  placed: Map<number, TierEntry>;
  onPlace: (appid: number, tier: Tier, before: number | null) => void;
  onClose: () => void;
}) {
  const [index, setIndex] = useState(0);
  const [done, setDone] = useState<{ name: string; tier: Tier }[]>([]);
  const appid = queue[index] as number | undefined;
  const game = appid !== undefined ? games.get(appid) : undefined;
  const placeAndNext = (tier: Tier | null, before: number | null = null) => {
    if (game && tier) {
      onPlace(game.appid, tier, before);
      setDone((d) => [{ name: game.name, tier }, ...d]);
    }
    setIndex((i) => i + 1);
  };
  return (
    <Modal title="Quick rank" onClose={onClose} wide>
      {!game ? (
        <p className="quick-done">{done.length ? `Done: ${done.length.toLocaleString()} ranked.` : "Nothing left to rank."}</p>
      ) : (
        // Keyed by game, so each one starts its own search from the list as it stands now.
        <QuickRankGame key={game.appid} game={game} games={games} placed={placed} index={index} total={queue.length} onDone={placeAndNext} />
      )}
      {done.length > 0 && (
        <p className="muted small quick-log">
          {done
            .slice(0, 3)
            .map((d) => `${d.name} → ${TIER_BY_ID.get(d.tier)!.label}`)
            .join(" · ")}
        </p>
      )}
    </Modal>
  );
}

function QuickRankGame({
  game,
  games,
  placed,
  index,
  total,
  onDone,
}: {
  game: LibraryGame;
  games: Map<number, LibraryGame>;
  placed: Map<number, TierEntry>;
  index: number;
  total: number;
  /** A tier and spot, or null to skip. */
  onDone: (tier: Tier | null, before?: number | null) => void;
}) {
  // The ranked list when this game came up: best first, without the game itself.
  const [ranked] = useState(() => {
    const ids = QUICK_TIERS.flatMap((t) =>
      [...placed.values()]
        .filter((e) => e.tier === t && e.appid !== game.appid && games.has(e.appid))
        .sort(byPosition)
        .map((e) => e.appid),
    );
    return { ids, tiers: ids.map((id) => placed.get(id)!.tier as string) };
  });
  const [search, setSearch] = useState<Search>(() => startSearch(ranked.ids.length));
  const finished = useRef(false);

  const mid = probe(search);
  const versus = mid !== null ? games.get(ranked.ids[mid]) : undefined;
  const choices = mid === null ? (tierChoices(ranked.tiers, search.lo, QUICK_TIERS) as Tier[]) : [];
  const finish = (tier: Tier | null) => {
    if (finished.current) return;
    finished.current = true;
    onDone(tier, tier ? placeBefore(ranked.ids, ranked.tiers, search.lo, tier) : null);
  };
  // One possible tier: no need to ask.
  useEffect(() => {
    if (mid === null && choices.length === 1) finish(choices[0]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mid]);

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (mid === null) return;
      if (e.key === "ArrowLeft") setSearch((s) => answer(s, true));
      else if (e.key === "ArrowRight") setSearch((s) => answer(s, false));
      else if (e.key === "Backspace") setSearch((s) => undo(s));
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  });

  const side = (g: LibraryGame, onPick: () => void, badge?: Tier) => {
    const src = imageUrl(g.appid, "capsule", g.img.capsule);
    const b = badge ? TIER_BY_ID.get(badge) : null;
    return (
      <button className="duel-card" onClick={onPick}>
        {src ? <img src={src} alt="" /> : <div className="placeholder">{g.name}</div>}
        <strong>{g.name}</strong>
        <span className="muted small">
          {formatPlaytime(g.playtime)}
          {b && (
            <>
              {" · "}
              <span className="tier-chip" style={{ background: b.color, color: b.ink }}>
                {b.label}
              </span>
            </>
          )}
        </span>
      </button>
    );
  };

  const left = questionsLeft(search);
  return (
    <>
      <p className="muted small">
        Game {index + 1} of {total.toLocaleString()}
        {mid !== null && ` · ${left} more ${left === 1 ? "question" : "questions"} at most`}
      </p>
      {mid !== null && versus ? (
        <>
          <h4 className="quick-q">Which is better? (← or →)</h4>
          <div className="duel">
            {side(game, () => setSearch((s) => answer(s, true)))}
            <span className="duel-vs">vs</span>
            {side(versus, () => setSearch((s) => answer(s, false)), placed.get(versus.appid)?.tier)}
          </div>
        </>
      ) : choices.length > 1 ? (
        <>
          <h4 className="quick-q">
            {ranked.ids.length ? "It lands between tiers. " : ""}Where does <em>{game.name}</em> go?
          </h4>
          <div className="tier-buttons quick-tiers">
            {choices.map((t) => {
              const d = TIER_BY_ID.get(t)!;
              return (
                <button key={t} style={{ background: d.color, color: d.ink }} onClick={() => finish(t)}>
                  {d.label}
                </button>
              );
            })}
          </div>
        </>
      ) : null}
      <div className="quick-actions">
        <button className="secondary" onClick={() => setSearch((s) => undo(s))} disabled={!search.steps.length}>
          Back
        </button>
        <button className="secondary" onClick={() => finish(null)}>
          Skip this game
        </button>
        <button className="secondary danger" onClick={() => finish("never")}>
          Never again
        </button>
      </div>
    </>
  );
}
function FullTier({
  tier,
  games,
  over,
  insertEnd,
  placedAt,
  renderCard,
  onClose,
}: {
  tier: Tier;
  games: LibraryGame[];
  over: boolean;
  insertEnd: boolean;
  placedAt: (appid: number) => number;
  renderCard: (g: LibraryGame, draggable: boolean) => ReactNode;
  onClose: () => void;
}) {
  const t = TIER_BY_ID.get(tier)!;
  const [q, setQ] = useState("");
  const [sort, setSort] = useState<FullSort>("order");
  const reorderable = sort === "order" && !q;
  const list = useMemo(() => {
    const n = norm(q);
    const l = n ? games.filter((g) => norm(g.name).includes(n)) : [...games];
    if (sort === "name") l.sort((a, b) => a.name.localeCompare(b.name));
    else if (sort === "most") l.sort((a, b) => b.playtime - a.playtime);
    else if (sort === "recent") l.sort((a, b) => placedAt(b.appid) - placedAt(a.appid));
    return l;
  }, [games, q, sort, placedAt]);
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
          <option value="order">Your order</option>
          <option value="recent">Recently ranked</option>
          <option value="name">A–Z</option>
          <option value="most">Most played</option>
        </select>
      </div>
      <p className="muted small">
        {reorderable ? "Drag to reorder. Click a game to move it to another tier." : "Click a game to move it. Switch to Your order (with no search) to drag."}
      </p>
      <div
        className={`full-tier-grid${over ? " over" : ""}${insertEnd ? " insert-end" : ""}`}
        {...(reorderable ? { "data-drop": tier, "data-tail": "" } : {})}
      >
        {list.length ? list.map((g) => renderCard(g, reorderable)) : <p className="muted">Nothing here yet.</p>}
      </div>
    </Modal>
  );
}
