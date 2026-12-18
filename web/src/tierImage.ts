/**
 * Draws the tier list as a PNG for sharing: a title, one row per tier with its colour
 * label and game art, and a footer. Art comes from the app's own image cache (same
 * origin), so the canvas stays exportable.
 */

export interface ImageRow {
  label: string;
  color: string;
  ink: string;
  /** Art URLs (null: no art, a name tile is drawn instead), in tier order. */
  games: { name: string; src: string | null }[];
  /** Games in the tier; more than games.length adds a "+N" tile. */
  total: number;
}

const SCALE = 2;
const PAD = 28;
const LABEL_W = 116;
const CELL_W = 72;
const CELL_H = 108;
const GAP = 6;
const ROW_PAD = 8;
const ROW_GAP = 6;
const BG = "#0e1014";
const ROW_BG = "#1a1e26";
const TEXT = "#eef0f4";
const MUTED = "#8b93a1";
const FONT = 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';

export function loadImage(src: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

/** Draws img to fill the box, cropping the overflow (like object-fit: cover). */
export function cover(g: CanvasRenderingContext2D, img: HTMLImageElement, x: number, y: number, w: number, h: number) {
  const scale = Math.max(w / img.naturalWidth, h / img.naturalHeight);
  const sw = w / scale;
  const sh = h / scale;
  g.drawImage(img, (img.naturalWidth - sw) / 2, (img.naturalHeight - sh) / 2, sw, sh, x, y, w, h);
}

export function roundRect(g: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  g.beginPath();
  g.roundRect(x, y, w, h, r);
}

/** Wraps text to lines no wider than width (by words; long words are left whole). */
export function wrap(g: CanvasRenderingContext2D, text: string, width: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(/\s+/)) {
    const next = line ? `${line} ${word}` : word;
    if (line && g.measureText(next).width > width) {
      lines.push(line);
      line = word;
    } else line = next;
  }
  if (line) lines.push(line);
  return lines;
}

export async function renderTierImage(rows: ImageRow[], opts: { title: string; subtitle: string; columns: number }): Promise<HTMLCanvasElement> {
  const cols = opts.columns;
  const width = PAD * 2 + LABEL_W + GAP + cols * CELL_W + (cols - 1) * GAP + ROW_PAD * 2;
  const tiles = (r: ImageRow) => r.games.length + (r.total > r.games.length ? 1 : 0);
  const rowHeight = (r: ImageRow) => {
    const lines = Math.max(1, Math.ceil(tiles(r) / cols));
    return ROW_PAD * 2 + lines * CELL_H + (lines - 1) * GAP;
  };
  const headH = 84;
  const footH = 44;
  const height = PAD + headH + rows.reduce((s, r) => s + rowHeight(r) + ROW_GAP, 0) - ROW_GAP + footH + PAD / 2;

  const canvas = document.createElement("canvas");
  canvas.width = width * SCALE;
  canvas.height = height * SCALE;
  const g = canvas.getContext("2d")!;
  g.scale(SCALE, SCALE);
  g.fillStyle = BG;
  g.fillRect(0, 0, width, height);

  g.textBaseline = "alphabetic";
  g.fillStyle = TEXT;
  g.font = `800 30px ${FONT}`;
  g.fillText(opts.title, PAD, PAD + 32);
  g.fillStyle = MUTED;
  g.font = `400 15px ${FONT}`;
  g.fillText(opts.subtitle, PAD, PAD + 58);

  // Fetch every piece of art first, a few at a time so a big list doesn't flood the server.
  const all = rows.flatMap((r) => r.games.map((x) => x.src));
  const loaded = new Map<string, HTMLImageElement | null>();
  const queue = [...new Set(all.filter((s): s is string => !!s))];
  await Promise.all(
    Array.from({ length: 8 }, async () => {
      for (let src = queue.shift(); src; src = queue.shift()) loaded.set(src, await loadImage(src));
    }),
  );

  let y = PAD + headH;
  for (const r of rows) {
    const h = rowHeight(r);
    g.fillStyle = ROW_BG;
    roundRect(g, PAD, y, width - PAD * 2, h, 10);
    g.fill();
    g.fillStyle = r.color;
    roundRect(g, PAD, y, LABEL_W, h, 10);
    g.fill();
    g.fillRect(PAD + LABEL_W - 10, y, 10, h);

    g.fillStyle = r.ink;
    const big = r.label.length <= 2;
    g.font = big ? `800 44px ${FONT}` : `800 18px ${FONT}`;
    g.textAlign = "center";
    const lines = big ? [r.label] : wrap(g, r.label, LABEL_W - 16);
    const lineH = big ? 44 : 22;
    const cy = y + h / 2 - ((lines.length - 1) * lineH) / 2 + (big ? 15 : 6);
    lines.forEach((l, i) => g.fillText(l, PAD + LABEL_W / 2, cy + i * lineH));
    g.font = `600 12px ${FONT}`;
    g.globalAlpha = 0.75;
    g.fillText(`${r.total}`, PAD + LABEL_W / 2, y + h - 10);
    g.globalAlpha = 1;
    g.textAlign = "left";

    const x0 = PAD + LABEL_W + GAP + ROW_PAD;
    const cell = (i: number) => ({ x: x0 + (i % cols) * (CELL_W + GAP), y: y + ROW_PAD + Math.floor(i / cols) * (CELL_H + GAP) });
    r.games.forEach((game, i) => {
      const { x, y: cy2 } = cell(i);
      const img = game.src ? loaded.get(game.src) : null;
      g.save();
      roundRect(g, x, cy2, CELL_W, CELL_H, 6);
      g.clip();
      if (img) cover(g, img, x, cy2, CELL_W, CELL_H);
      else {
        g.fillStyle = "#262b35";
        g.fillRect(x, cy2, CELL_W, CELL_H);
        g.fillStyle = TEXT;
        g.font = `600 11px ${FONT}`;
        wrap(g, game.name, CELL_W - 10)
          .slice(0, 6)
          .forEach((l, k) => g.fillText(l, x + 5, cy2 + 16 + k * 14));
      }
      g.restore();
    });
    if (r.total > r.games.length) {
      const { x, y: cy2 } = cell(r.games.length);
      g.fillStyle = "#262b35";
      roundRect(g, x, cy2, CELL_W, CELL_H, 6);
      g.fill();
      g.fillStyle = MUTED;
      g.font = `800 18px ${FONT}`;
      g.textAlign = "center";
      g.fillText(`+${r.total - r.games.length}`, x + CELL_W / 2, cy2 + CELL_H / 2 + 6);
      g.textAlign = "left";
    }
    y += h + ROW_GAP;
  }

  g.fillStyle = MUTED;
  g.font = `600 13px ${FONT}`;
  g.textAlign = "right";
  g.fillText("Backlog Roulette", width - PAD, height - PAD / 2 - 8);
  g.textAlign = "left";
  return canvas;
}
