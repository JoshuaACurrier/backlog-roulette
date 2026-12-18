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
  const pickerOrder = pickerTier ? byTier.get(pickerTier)!.map((g) => g.appid) : [];

  return (
    <div className={`tiers-page${drag.state ? " dragging" : ""}`}>
      <section className="tier-board">
        <div className="tier-head">
          <h2>Tier list</h2>
          <span className="muted small">
            {ranked.toLocaleString()} ranked · drag a game into a tier where you want it, or click it to choose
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
          onClose={() => setPicker(null)}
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
  onClose,
}: {
  game: LibraryGame;
  current: Tier | null;
  canMoveUp: boolean;
  canMoveDown: boolean;
  onPick: (t: Tier | null) => void;
  onMove: (where: "top" | "end") => void;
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
    </Modal>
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
