/**
 * Spin effects: reel ticks and a win chime (WebAudio, no files), and confetti (a canvas
 * laid over the page for a moment). Both can be turned off on the spin page; confetti is
 * also off when the system asks for reduced motion.
 */

export const SOUND_KEY = "br.sound";
export const CONFETTI_KEY = "br.confetti";

export const prefOn = (key: string) => localStorage.getItem(key) !== "0";
export const reducedMotion = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;

let ctx: AudioContext | null = null;
let lastTick = 0;

/** Call from a click handler: browsers only start audio after a user gesture. */
export function unlockAudio(): void {
  if (!prefOn(SOUND_KEY)) return;
  try {
    ctx ??= new AudioContext();
    if (ctx.state === "suspended") void ctx.resume();
  } catch {
    ctx = null;
  }
}

function blip(freq: number, at: number, length: number, volume: number, type: OscillatorType = "square"): void {
  if (!ctx) return;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, at);
  gain.gain.setValueAtTime(volume, at);
  gain.gain.exponentialRampToValueAtTime(0.0001, at + length);
  osc.connect(gain).connect(ctx.destination);
  osc.start(at);
  osc.stop(at + length + 0.02);
}

/** One reel click. pitch varies it a little per reel. */
export function tick(pitch = 1): void {
  if (!ctx || !prefOn(SOUND_KEY)) return;
  const now = ctx.currentTime;
  // Fast reels pass several cards a frame: keep it a rattle, not a buzz.
  if (now - lastTick < 0.025) return;
  lastTick = now;
  blip(1800 * pitch, now, 0.03, 0.06);
}

/** A reel coming to rest. */
export function thunk(): void {
  if (!ctx || !prefOn(SOUND_KEY)) return;
  blip(140, ctx.currentTime, 0.12, 0.18, "triangle");
}

/** The win: a quick rising arpeggio. */
export function chime(): void {
  if (!ctx || !prefOn(SOUND_KEY)) return;
  const t = ctx.currentTime;
  [523.25, 659.25, 783.99, 1046.5].forEach((f, i) => blip(f, t + i * 0.08, 0.35, 0.09, "triangle"));
}

const COLORS = ["#f5b83d", "#4fd1c5", "#f56565", "#9f7aea", "#68d391", "#63b3ed"];

/** A burst of confetti from the top of the given element (or the middle of the screen). */
export function confetti(from?: Element | null): void {
  if (!prefOn(CONFETTI_KEY) || reducedMotion()) return;
  const canvas = document.createElement("canvas");
  canvas.className = "confetti";
  canvas.setAttribute("aria-hidden", "true");
  const dpr = window.devicePixelRatio || 1;
  canvas.width = window.innerWidth * dpr;
  canvas.height = window.innerHeight * dpr;
  document.body.appendChild(canvas);
  const g = canvas.getContext("2d");
  if (!g) return canvas.remove();
  g.scale(dpr, dpr);

  const box = from?.getBoundingClientRect();
  const ox = box ? box.left + box.width / 2 : window.innerWidth / 2;
  const oy = box ? Math.max(40, box.top + 40) : window.innerHeight / 3;
  const parts = Array.from({ length: 160 }, () => {
    const angle = -Math.PI / 2 + (Math.random() - 0.5) * Math.PI * 0.9;
    const speed = 6 + Math.random() * 9;
    return {
      x: ox + (Math.random() - 0.5) * 120,
      y: oy,
      vx: Math.cos(angle) * speed,
      vy: Math.sin(angle) * speed,
      size: 5 + Math.random() * 6,
      spin: Math.random() * Math.PI,
      vspin: (Math.random() - 0.5) * 0.3,
      color: COLORS[Math.floor(Math.random() * COLORS.length)],
    };
  });
  const start = performance.now();
  const LIFE = 2200;
  const frame = (t: number) => {
    const age = t - start;
    g.clearRect(0, 0, window.innerWidth, window.innerHeight);
    g.globalAlpha = Math.max(0, 1 - Math.max(0, age - LIFE * 0.6) / (LIFE * 0.4));
    for (const p of parts) {
      p.vy += 0.28;
      p.vx *= 0.99;
      p.x += p.vx;
      p.y += p.vy;
      p.spin += p.vspin;
      g.save();
      g.translate(p.x, p.y);
      g.rotate(p.spin);
      g.fillStyle = p.color;
      g.fillRect(-p.size / 2, -p.size / 4, p.size, p.size / 2);
      g.restore();
    }
    if (age < LIFE) requestAnimationFrame(frame);
    else canvas.remove();
  };
  requestAnimationFrame(frame);
}

/**
 * Calls onIndex whenever a different card passes the marker of a moving strip, by reading
 * the strip's live transform each frame. Returns a stop function.
 */
export function watchStrip(strip: HTMLElement, axis: "x" | "y", marker: () => number, step: number, onIndex: (i: number) => void): () => void {
  let last = Number.NaN;
  let raf = 0;
  const loop = () => {
    const m = new DOMMatrixReadOnly(getComputedStyle(strip).transform);
    const offset = axis === "x" ? m.m41 : m.m42;
    const i = Math.floor((marker() - offset) / step);
    if (i !== last) {
      if (!Number.isNaN(last)) onIndex(i);
      last = i;
    }
    raf = requestAnimationFrame(loop);
  };
  raf = requestAnimationFrame(loop);
  return () => cancelAnimationFrame(raf);
}
