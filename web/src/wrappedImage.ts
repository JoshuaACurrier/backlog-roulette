import { cover, loadImage, roundRect, wrap } from "./tierImage";

/**
 * The Wrapped summary as a 1080×1350 PNG (4:5, what most feeds and chats show whole):
 * a title, a grid of headline numbers, the top games' art, and up to two lines of
 * highlights. Art comes from the app's own image cache, so the canvas stays exportable.
 */

export interface SummaryImage {
  title: string;
  subtitle: string;
  stats: { value: string; label: string }[];
  games: { name: string; src: string | null }[];
  lines: string[];
}

const W = 1080;
const H = 1350;
const PAD = 72;
const FONT = 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';

export async function renderWrappedImage(s: SummaryImage): Promise<HTMLCanvasElement> {
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const g = canvas.getContext("2d")!;

  const bg = g.createLinearGradient(0, 0, W, H);
  bg.addColorStop(0, "#2a1458");
  bg.addColorStop(0.55, "#13204a");
  bg.addColorStop(1, "#0b0e14");
  g.fillStyle = bg;
  g.fillRect(0, 0, W, H);
  // A soft glow behind the title.
  const glow = g.createRadialGradient(W * 0.85, 120, 10, W * 0.85, 120, 520);
  glow.addColorStop(0, "rgba(245, 184, 61, 0.35)");
  glow.addColorStop(1, "rgba(245, 184, 61, 0)");
  g.fillStyle = glow;
  g.fillRect(0, 0, W, H);

  let y = PAD + 20;
  g.fillStyle = "#f5b83d";
  g.font = `800 30px ${FONT}`;
  g.fillText(s.subtitle.toUpperCase(), PAD, y);
  y += 84;
  g.fillStyle = "#ffffff";
  g.font = `900 92px ${FONT}`;
  for (const line of wrap(g, s.title, W - PAD * 2).slice(0, 2)) {
    g.fillText(line, PAD, y);
    y += 96;
  }

  // Headline numbers: two columns.
  y += 10;
  const colW = (W - PAD * 2 - 24) / 2;
  const cellH = 132;
  s.stats.slice(0, 6).forEach((st, i) => {
    const x = PAD + (i % 2) * (colW + 24);
    const top = y + Math.floor(i / 2) * (cellH + 18);
    g.fillStyle = "rgba(255, 255, 255, 0.07)";
    roundRect(g, x, top, colW, cellH, 20);
    g.fill();
    g.fillStyle = "#ffffff";
    g.font = `800 58px ${FONT}`;
    g.fillText(st.value, x + 28, top + 70);
    g.fillStyle = "#b9c0cc";
    g.font = `500 26px ${FONT}`;
    g.fillText(st.label, x + 28, top + 108);
  });
  y += Math.ceil(Math.min(s.stats.length, 6) / 2) * (cellH + 18) + 24;

  // Top games.
  const games = s.games.slice(0, 5);
  if (games.length) {
    const gap = 16;
    const w = (W - PAD * 2 - gap * 4) / 5;
    const h = w * 1.5;
    const imgs = await Promise.all(games.map((gm) => (gm.src ? loadImage(gm.src) : Promise.resolve(null))));
    games.forEach((gm, i) => {
      const x = PAD + i * (w + gap);
      g.save();
      roundRect(g, x, y, w, h, 14);
      g.clip();
      const img = imgs[i];
      if (img) cover(g, img, x, y, w, h);
      else {
        g.fillStyle = "#1e232c";
        g.fillRect(x, y, w, h);
        g.fillStyle = "#e6e9ef";
        g.font = `700 20px ${FONT}`;
        wrap(g, gm.name, w - 20)
          .slice(0, 4)
          .forEach((l, k) => g.fillText(l, x + 10, y + 34 + k * 24));
      }
      g.restore();
    });
    y += h + 40;
  }

  // Highlights.
  g.font = `600 32px ${FONT}`;
  for (const text of s.lines) {
    for (const line of wrap(g, text, W - PAD * 2).slice(0, 2)) {
      if (y > H - PAD - 40) break;
      g.fillStyle = "#e6e9ef";
      g.fillText(line, PAD, y);
      y += 42;
    }
    y += 8;
  }

  g.fillStyle = "#8b93a1";
  g.font = `700 26px ${FONT}`;
  g.fillText("Backlog Roulette", PAD, H - PAD + 20);
  return canvas;
}
