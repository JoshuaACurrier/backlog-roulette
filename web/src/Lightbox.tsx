import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";

/**
 * Full-size screenshots in a window over the page. Arrows at the sides (or the arrow keys,
 * or a swipe) step through them and wrap around; Escape or a click outside closes it. The
 * thumbnail shows, blurred, until the full image arrives from the cache.
 */
export function Lightbox({ appid, indexes, start, onClose }: { appid: number; indexes: number[]; start: number; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [at, setAt] = useState(Math.max(0, indexes.indexOf(start)));
  const [loaded, setLoaded] = useState(false);
  const swipe = useRef<number | null>(null);
  const n = indexes.length;
  const full = (i: number) => `/api/img/${appid}/shotfull/${indexes[(i + n) % n]}`;
  const step = (d: number) => {
    setLoaded(false);
    setAt((i) => (i + d + n) % n);
  };

  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
  }, []);
  // Fetch the neighbours ahead so stepping feels instant.
  useEffect(() => {
    if (n > 1) for (const d of [1, -1]) new Image().src = full(at + d);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [at]);

  const onKey = (e: ReactKeyboardEvent) => {
    if (e.key === "ArrowRight") step(1);
    else if (e.key === "ArrowLeft") step(-1);
    else return;
    e.preventDefault();
  };
  const down = (e: ReactPointerEvent) => {
    if (e.pointerType === "touch") swipe.current = e.clientX;
  };
  const up = (e: ReactPointerEvent) => {
    if (swipe.current === null) return;
    const dx = e.clientX - swipe.current;
    swipe.current = null;
    if (Math.abs(dx) > 50) step(dx < 0 ? 1 : -1);
  };

  return (
    <dialog
      ref={ref}
      className="lightbox"
      onClose={onClose}
      onKeyDown={onKey}
      onClick={(e) => e.target === e.currentTarget && ref.current?.close()}
      aria-label={`Screenshot ${at + 1} of ${n}`}
    >
      <div className="lightbox-stage" onPointerDown={down} onPointerUp={up} onClick={(e) => e.target === e.currentTarget && ref.current?.close()}>
        <img
          className="lightbox-thumb"
          src={`/api/img/${appid}/shot/${indexes[at]}`}
          alt=""
          aria-hidden
          style={{ visibility: loaded ? "hidden" : "visible" }}
        />
        <img key={at} className={`lightbox-img${loaded ? " ready" : ""}`} src={full(at)} alt={`Screenshot ${at + 1}`} onLoad={() => setLoaded(true)} />
      </div>
      {n > 1 && (
        <>
          <button className="lightbox-arrow prev" onClick={() => step(-1)} aria-label="Previous screenshot">
            ‹
          </button>
          <button className="lightbox-arrow next" onClick={() => step(1)} aria-label="Next screenshot">
            ›
          </button>
        </>
      )}
      <div className="lightbox-bar">
        <span>
          {at + 1} / {n}
        </span>
        <button className="lightbox-close" onClick={() => ref.current?.close()} aria-label="Close">
          ×
        </button>
      </div>
    </dialog>
  );
}
