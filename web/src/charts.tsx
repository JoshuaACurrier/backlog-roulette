import { useLayoutEffect, useRef, useState, type ReactNode } from "react";

/**
 * Small SVG charts for the Stats page, following the dataviz method: thin marks (bars
 * at most 24px, 4px rounded data-ends, 2px lines), hairline grid, a 2px surface gap
 * between touching fills, a legend for two or more series, a hover/focus tooltip on
 * every mark, and a table view in every card. Colours are the validated slots in
 * styles.css (--viz-*), checked against the panel surface.
 */

export interface Series {
  name: string;
  /** A CSS colour, normally var(--viz-...). */
  color: string;
}

export interface TableView {
  columns: string[];
  rows: (string | number)[][];
}

// --- Frame ---

export function ChartCard({
  title,
  subtitle,
  table,
  legend,
  children,
}: {
  title: string;
  subtitle?: ReactNode;
  table?: TableView;
  legend?: Series[];
  children: ReactNode;
}) {
  const [asTable, setAsTable] = useState(false);
  return (
    <figure className="viz card">
      <header className="viz-head">
        <div>
          <h3>{title}</h3>
          {subtitle && <p className="viz-sub">{subtitle}</p>}
        </div>
        {table && (
          <button className="secondary small" onClick={() => setAsTable((v) => !v)} aria-pressed={asTable}>
            {asTable ? "Chart" : "Table"}
          </button>
        )}
      </header>
      {legend && legend.length > 1 && !asTable && <Legend series={legend} />}
      {asTable && table ? <DataTable table={table} /> : children}
    </figure>
  );
}

export function Legend({ series, line }: { series: Series[]; line?: boolean }) {
  return (
    <ul className="viz-legend">
      {series.map((s) => (
        <li key={s.name}>
          <span className={line ? "key-line" : "key-box"} style={{ background: s.color }} />
          {s.name}
        </li>
      ))}
    </ul>
  );
}

function DataTable({ table }: { table: TableView }) {
  return (
    <div className="viz-table-wrap">
      <table className="viz-table">
        <thead>
          <tr>
            {table.columns.map((c) => (
              <th key={c}>{c}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {table.rows.map((r, i) => (
            <tr key={i}>
              {r.map((v, j) => (
                <td key={j} className={typeof v === "number" ? "num" : undefined}>
                  {typeof v === "number" ? v.toLocaleString() : v}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// --- Shared pieces ---

/** The plot's width, tracked as the card resizes. */
function useWidth(): [React.RefObject<HTMLDivElement | null>, number] {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(600);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth || 600));
    ro.observe(el);
    setWidth(el.clientWidth || 600);
    return () => ro.disconnect();
  }, []);
  return [ref, width];
}

interface Tip {
  x: number;
  y: number;
  title: string;
  rows: { label: string; value: string; color?: string }[];
}

/** One tooltip per chart: values lead, labels follow, line keys for the series. */
function Tooltip({ tip, width }: { tip: Tip | null; width: number }) {
  if (!tip) return null;
  const left = Math.min(Math.max(tip.x + 12, 0), width - 200);
  return (
    <div className="viz-tip" style={{ left, top: Math.max(tip.y - 12, 0) }} role="status">
      <div className="viz-tip-title">{tip.title}</div>
      {tip.rows.map((r) => (
        <div key={r.label} className="viz-tip-row">
          {r.color && <span className="key-line" style={{ background: r.color }} />}
          <strong>{r.value}</strong> <span>{r.label}</span>
        </div>
      ))}
    </div>
  );
}

/** Rounded axis maximum and ticks: 0, step, 2·step, ... */
function niceTicks(max: number, count = 4): number[] {
  if (max <= 0) return [0, 1];
  const raw = max / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw)!;
  const ticks = [];
  for (let v = 0; v < max + step * 0.999; v += step) ticks.push(Number(v.toPrecision(12)));
  return ticks;
}

export const compact = (n: number) =>
  n >= 10_000 ? `${Math.round(n / 1000)}K` : n >= 1000 && n % 1000 !== 0 ? n.toLocaleString() : n.toLocaleString();

/** A bar with a 4px rounded data-end and a square baseline end. */
function barPath(x: number, y: number, w: number, h: number, round: "top" | "right" | "none"): string {
  const r = Math.min(4, round === "top" ? h : w, round === "top" ? w / 2 : h / 2);
  if (round === "none" || r <= 0) return `M${x},${y}h${w}v${h}h${-w}z`;
  if (round === "top")
    return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}z`;
  return `M${x},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h - r}Q${x + w},${y + h} ${x + w - r},${y + h}H${x}z`;
}

// --- Column chart (stacked when there are several series) ---

export function ColumnChart({
  data,
  series,
  height = 220,
  format = (n: number) => n.toLocaleString(),
  tickFor = () => true,
}: {
  data: { label: string; values: number[] }[];
  series: Series[];
  height?: number;
  format?: (n: number) => string;
  /** Which columns get an axis label (all by default). */
  tickFor?: (label: string, i: number) => boolean;
}) {
  const [ref, width] = useWidth();
  const [tip, setTip] = useState<Tip | null>(null);
  const [hover, setHover] = useState<number | null>(null);
  const pad = { l: 44, r: 8, t: 8, b: 26 };
  const plotW = Math.max(width - pad.l - pad.r, 50);
  const plotH = height - pad.t - pad.b;
  const max = Math.max(1, ...data.map((d) => d.values.reduce((s, v) => s + v, 0)));
  const ticks = niceTicks(max);
  const top = ticks[ticks.length - 1];
  const band = plotW / Math.max(data.length, 1);
  const barW = Math.min(24, Math.max(band - 2, 1));
  const y = (v: number) => pad.t + plotH - (v / top) * plotH;
  // Axis labels: the ones asked for, thinned so none overlap (about 7px a character),
  // always keeping the last.
  const labelled = new Set<number>();
  {
    const wanted = data.map((d, i) => i).filter((i) => tickFor(data[i].label, i));
    const half = (i: number) => (data[i].label.length * 7) / 2 + 6;
    const at = (i: number) => pad.l + band * i + band / 2;
    const lastWanted = wanted[wanted.length - 1];
    let edge = -Infinity;
    for (const i of wanted) {
      const clearsLast = i === lastWanted || at(i) + half(i) <= at(lastWanted) - half(lastWanted);
      if (at(i) - half(i) >= edge && clearsLast) {
        labelled.add(i);
        edge = at(i) + half(i);
      }
    }
  }

  const show = (i: number, x: number, yy: number) => {
    const d = data[i];
    setHover(i);
    setTip({
      x,
      y: yy,
      title: d.label,
      rows: series.map((s, k) => ({ label: s.name, value: format(d.values[k] ?? 0), color: series.length > 1 ? s.color : undefined })),
    });
  };
  return (
    <div className="viz-plot" ref={ref} onPointerLeave={() => (setTip(null), setHover(null))}>
      <svg width={width} height={height} role="img" aria-label={`Column chart, ${data.length} columns`}>
        {ticks.map((t) => (
          <g key={t}>
            <line x1={pad.l} x2={width - pad.r} y1={y(t)} y2={y(t)} className={t === 0 ? "viz-axis" : "viz-grid"} />
            <text x={pad.l - 8} y={y(t) + 4} className="viz-tick" textAnchor="end">
              {compact(t)}
            </text>
          </g>
        ))}
        {data.map((d, i) => {
          const cx = pad.l + band * i + band / 2;
          let acc = 0;
          const last = d.values.reduce((k, v, j) => (v > 0 ? j : k), -1);
          return (
            <g key={d.label} className={hover === i ? "viz-hover" : undefined}>
              {d.values.map((v, k) => {
                if (v <= 0) return null;
                const y0 = y(acc);
                acc += v;
                const y1 = y(acc);
                // The 2px surface gap sits under every segment but the first.
                const h = Math.max(y0 - y1 - (k > 0 ? 2 : 0), 1);
                return <path key={k} d={barPath(cx - barW / 2, y1, barW, h, k === last ? "top" : "none")} fill={series[k].color} />;
              })}
              {labelled.has(i) && (
                <text x={cx} y={height - 8} className="viz-tick" textAnchor="middle">
                  {d.label}
                </text>
              )}
              <rect
                x={pad.l + band * i}
                y={pad.t}
                width={band}
                height={plotH}
                fill="transparent"
                tabIndex={0}
                aria-label={`${d.label}: ${series.map((s, k) => `${s.name} ${format(d.values[k] ?? 0)}`).join(", ")}`}
                onPointerMove={(e) => show(i, e.nativeEvent.offsetX, e.nativeEvent.offsetY)}
                onFocus={() => show(i, cx, pad.t)}
                onBlur={() => (setTip(null), setHover(null))}
              />
            </g>
          );
        })}
      </svg>
      <Tooltip tip={tip} width={width} />
    </div>
  );
}

// --- Line chart (one series) ---

export function LineChart({
  data,
  name,
  height = 200,
  format = (n: number) => n.toLocaleString(),
  color = "var(--viz-1)",
}: {
  data: { label: string; value: number }[];
  name: string;
  height?: number;
  format?: (n: number) => string;
  color?: string;
}) {
  const [ref, width] = useWidth();
  const [at, setAt] = useState<number | null>(null);
  const pad = { l: 44, r: 64, t: 12, b: 26 };
  const plotW = Math.max(width - pad.l - pad.r, 50);
  const plotH = height - pad.t - pad.b;
  const values = data.map((d) => d.value);
  const lo = Math.min(...values);
  const hi = Math.max(...values);
  // A backlog moves a little at a time: start the axis near the data, not at zero.
  const span = Math.max(hi - lo, 10);
  const ticks = niceTicks(span).map((t) => t + Math.floor((lo - span * 0.15) / 10) * 10);
  const min = ticks[0];
  const max = ticks[ticks.length - 1] > hi ? ticks[ticks.length - 1] : hi + span * 0.1;
  const x = (i: number) => pad.l + (data.length < 2 ? plotW / 2 : (i / (data.length - 1)) * plotW);
  const y = (v: number) => pad.t + plotH - ((v - min) / (max - min || 1)) * plotH;
  const d = data.map((p, i) => `${i ? "L" : "M"}${x(i)},${y(p.value)}`).join("");
  const last = data.length - 1;
  const nearest = (px: number) => Math.round(((px - pad.l) / plotW) * Math.max(data.length - 1, 0));
  return (
    <div className="viz-plot" ref={ref} onPointerLeave={() => setAt(null)}>
      <svg
        width={width}
        height={height}
        role="img"
        aria-label={`${name}: ${data.length} points, latest ${format(data[last].value)}`}
        tabIndex={0}
        onPointerMove={(e) => setAt(Math.min(Math.max(nearest(e.nativeEvent.offsetX), 0), last))}
        onFocus={() => setAt(last)}
        onBlur={() => setAt(null)}
        onKeyDown={(e) => {
          if (e.key === "ArrowLeft") setAt((a) => Math.max((a ?? last) - 1, 0));
          if (e.key === "ArrowRight") setAt((a) => Math.min((a ?? last) + 1, last));
        }}
      >
        {ticks
          .filter((t) => t >= min && t <= max)
          .map((t) => (
            <g key={t}>
              <line x1={pad.l} x2={width - pad.r} y1={y(t)} y2={y(t)} className="viz-grid" />
              <text x={pad.l - 8} y={y(t) + 4} className="viz-tick" textAnchor="end">
                {compact(t)}
              </text>
            </g>
          ))}
        <text x={pad.l} y={height - 8} className="viz-tick">
          {data[0].label}
        </text>
        {data.length > 1 && (
          <text x={x(last)} y={height - 8} className="viz-tick" textAnchor="end">
            {data[last].label}
          </text>
        )}
        {at !== null && <line x1={x(at)} x2={x(at)} y1={pad.t} y2={pad.t + plotH} className="viz-axis" />}
        <path d={d} fill="none" stroke={color} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
        <circle cx={x(last)} cy={y(data[last].value)} r={5} fill={color} stroke="var(--viz-surface)" strokeWidth={2} />
        <text x={x(last) + 10} y={y(data[last].value) + 4} className="viz-label">
          {format(data[last].value)}
        </text>
        {at !== null && at !== last && <circle cx={x(at)} cy={y(data[at].value)} r={5} fill={color} stroke="var(--viz-surface)" strokeWidth={2} />}
      </svg>
      <Tooltip tip={at === null ? null : { x: x(at), y: y(data[at].value), title: data[at].label, rows: [{ label: name, value: format(data[at].value) }] }} width={width} />
    </div>
  );
}

// --- Dot pairs: two measures per row on one axis ---

export function DotPairs({
  rows,
  series,
  format,
}: {
  rows: { label: string; a: number; b: number }[];
  series: [Series, Series];
  format: (n: number) => string;
}) {
  const [ref, width] = useWidth();
  const [tip, setTip] = useState<Tip | null>(null);
  const [hover, setHover] = useState<number | null>(null);
  const rowH = 30;
  const labelW = Math.min(170, width * 0.35);
  const pad = { l: labelW + 12, r: 16, t: 6, b: 24 };
  const plotW = Math.max(width - pad.l - pad.r, 50);
  const height = pad.t + rows.length * rowH + pad.b;
  const ticks = niceTicks(Math.max(0.01, ...rows.flatMap((r) => [r.a, r.b])), 4);
  const top = ticks[ticks.length - 1];
  const x = (v: number) => pad.l + (v / top) * plotW;
  const show = (i: number, px: number, py: number) => {
    const r = rows[i];
    setHover(i);
    setTip({ x: px, y: py, title: r.label, rows: [
      { label: series[0].name, value: format(r.a), color: series[0].color },
      { label: series[1].name, value: format(r.b), color: series[1].color },
    ] });
  };
  return (
    <div className="viz-plot" ref={ref} onPointerLeave={() => (setTip(null), setHover(null))}>
      <svg width={width} height={height} role="img" aria-label={`${rows.length} rows comparing ${series[0].name} with ${series[1].name}`}>
        {ticks.map((t) => (
          <g key={t}>
            <line x1={x(t)} x2={x(t)} y1={pad.t} y2={height - pad.b} className={t === 0 ? "viz-axis" : "viz-grid"} />
            <text x={x(t)} y={height - 8} className="viz-tick" textAnchor="middle">
              {format(t)}
            </text>
          </g>
        ))}
        {rows.map((r, i) => {
          const cy = pad.t + i * rowH + rowH / 2;
          return (
            <g key={r.label} className={hover === i ? "viz-hover" : undefined}>
              <text x={labelW} y={cy + 4} className="viz-label" textAnchor="end">
                {r.label}
              </text>
              <line x1={x(Math.min(r.a, r.b))} x2={x(Math.max(r.a, r.b))} y1={cy} y2={cy} className="viz-connector" />
              <circle cx={x(r.a)} cy={cy} r={5} fill={series[0].color} stroke="var(--viz-surface)" strokeWidth={2} />
              <circle cx={x(r.b)} cy={cy} r={5} fill={series[1].color} stroke="var(--viz-surface)" strokeWidth={2} />
              <rect
                x={0}
                y={cy - rowH / 2}
                width={width}
                height={rowH}
                fill="transparent"
                tabIndex={0}
                aria-label={`${r.label}: ${series[0].name} ${format(r.a)}, ${series[1].name} ${format(r.b)}`}
                onPointerMove={(e) => show(i, e.nativeEvent.offsetX, e.nativeEvent.offsetY)}
                onFocus={() => show(i, x(Math.max(r.a, r.b)), cy)}
                onBlur={() => (setTip(null), setHover(null))}
              />
            </g>
          );
        })}
      </svg>
      <Tooltip tip={tip} width={width} />
    </div>
  );
}

// --- 100% stacked rows (ordered parts, such as tiers) ---

export function ShareRows({ rows, series }: { rows: { label: string; parts: number[] }[]; series: Series[] }) {
  const [ref, width] = useWidth();
  const [tip, setTip] = useState<Tip | null>(null);
  const rowH = 32;
  const barH = 20;
  const labelW = Math.min(170, width * 0.35);
  const totalW = 44;
  const pad = { l: labelW + 12, r: totalW };
  const plotW = Math.max(width - pad.l - pad.r, 50);
  const height = rows.length * rowH;
  return (
    <div className="viz-plot" ref={ref} onPointerLeave={() => setTip(null)}>
      <svg width={width} height={height} role="img" aria-label={`${rows.length} rows, each split into ${series.map((s) => s.name).join(", ")}`}>
        {rows.map((r, i) => {
          const total = r.parts.reduce((s, v) => s + v, 0) || 1;
          const cy = i * rowH + rowH / 2;
          const last = r.parts.reduce((k, v, j) => (v > 0 ? j : k), -1);
          let acc = 0;
          return (
            <g key={r.label}>
              <text x={labelW} y={cy + 4} className="viz-label" textAnchor="end">
                {r.label}
              </text>
              {r.parts.map((v, k) => {
                if (v <= 0) return null;
                const x0 = pad.l + (acc / total) * plotW;
                acc += v;
                const w = Math.max((v / total) * plotW - (k < last ? 2 : 0), 1);
                const show = (px: number, py: number) =>
                  setTip({
                    x: px,
                    y: py,
                    title: `${r.label}: ${series[k].name}`,
                    rows: [{ label: `of ${total} ranked (${Math.round((v / total) * 100)}%)`, value: v.toLocaleString(), color: series[k].color }],
                  });
                return (
                  <path
                    key={k}
                    d={barPath(x0, cy - barH / 2, w, barH, k === last ? "right" : "none")}
                    fill={series[k].color}
                    tabIndex={0}
                    className="viz-seg"
                    aria-label={`${r.label}, ${series[k].name}: ${v}`}
                    onPointerMove={(e) => show(e.nativeEvent.offsetX, e.nativeEvent.offsetY)}
                    onFocus={() => show(x0 + w / 2, cy)}
                    onBlur={() => setTip(null)}
                  />
                );
              })}
              <text x={width - 4} y={cy + 4} className="viz-tick" textAnchor="end">
                {total}
              </text>
            </g>
          );
        })}
      </svg>
      <Tooltip tip={tip} width={width} />
    </div>
  );
}

// --- Tall segmented bar: one whole, a few parts ---

export function SegmentedBar({ parts }: { parts: { name: string; value: number; color: string; ink?: string }[] }) {
  const total = parts.reduce((s, p) => s + p.value, 0);
  const [tip, setTip] = useState<string | null>(null);
  if (!total) return null;
  return (
    <div className="viz-segbar-wrap">
      <div className="viz-segbar" role="img" aria-label={parts.map((p) => `${p.name} ${p.value}`).join(", ")}>
        {parts
          .filter((p) => p.value > 0)
          .map((p) => {
            const share = p.value / total;
            const label = `${Math.round(share * 100)}%`;
            return (
              <div
                key={p.name}
                className="viz-segbar-part"
                style={{ flexGrow: p.value, background: p.color, color: p.ink ?? "#fff" }}
                tabIndex={0}
                title={`${p.name}: ${p.value} (${label})`}
                onPointerEnter={() => setTip(`${p.value.toLocaleString()} ${p.name} (${label})`)}
                onFocus={() => setTip(`${p.value.toLocaleString()} ${p.name} (${label})`)}
                onPointerLeave={() => setTip(null)}
                onBlur={() => setTip(null)}
              >
                {/* Printed only where it fits: about 7px a character plus padding. */}
                <span className={share * 100 * 6 >= label.length * 7 + 12 ? "" : "viz-hidden"}>{label}</span>
              </div>
            );
          })}
      </div>
      <Legend series={parts.filter((p) => p.value > 0).map((p) => ({ name: `${p.name} (${p.value})`, color: p.color }))} />
      <p className="viz-sub viz-segbar-tip" aria-live="polite">
        {tip ?? "\u00a0"}
      </p>
    </div>
  );
}

// --- Stat tile ---

export function StatTile({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div className="stat-tile card">
      <span className="stat-label">{label}</span>
      <span className="stat-value">{value}</span>
      {note && <span className="stat-note">{note}</span>}
    </div>
  );
}
