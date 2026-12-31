// Small SVG charts for Analytics. Thin marks, recessive axes, a legend for 2+ series, and a hover
// tooltip on every chart. Colors come from CSS variables (validated chart colors per theme).
import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";

export interface Series { key: string; label: string; color: string }

function Legend({ series }: { series: Series[] }) {
  if (series.length < 2) return null;
  return (
    <div className="mb-2 flex flex-wrap gap-3 text-[11px] text-muted">
      {series.map((s) => (
        <span key={s.key} className="flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-sm" style={{ background: s.color }} />{s.label}</span>
      ))}
    </div>
  );
}

function Tip({ x, y, children }: { x: number; y: number; children: ReactNode }) {
  return (
    <div className="pointer-events-none absolute z-10 min-w-28 rounded-md border border-line bg-panel px-2 py-1.5 text-[11px] shadow-lg" style={{ left: x, top: y, transform: "translate(-50%, calc(-100% - 8px))" }}>
      {children}
    </div>
  );
}

/** The chart's real pixel width, so text and marks are drawn at their true size at any card width. */
function useWidth(ref: RefObject<HTMLDivElement | null>) {
  const [w, setW] = useState(640);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setW(Math.max(240, Math.round(e.contentRect.width))));
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return w;
}

const PAD = { l: 40, r: 10, t: 8, b: 20 };

/** Stacked bars, one per row (e.g. per day). */
export function StackedBars({ rows, series, xLabel, height = 160, unit = "" }: { rows: Record<string, any>[]; series: Series[]; xLabel: (r: Record<string, any>) => string; height?: number; unit?: string }) {
  const [hover, setHover] = useState<number | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const W = useWidth(box);
  const totals = rows.map((r) => series.reduce((n, s) => n + (Number(r[s.key]) || 0), 0));
  const max = Math.max(1, ...totals);
  // Round axis: small counts as they are, otherwise up to an even step so the middle tick is whole.
  const niceMax = max <= 4 ? max : max <= 10 ? Math.ceil(max / 2) * 2 : Math.ceil(max / 10) * 10;
  const H = height;
  const iw = W - PAD.l - PAD.r;
  const ih = H - PAD.t - PAD.b;
  const step = iw / Math.max(1, rows.length);
  const bw = Math.max(2, Math.min(18, step - 2));
  const y = (v: number) => PAD.t + ih - (v / niceMax) * ih;
  const ticks = [...new Set([0, niceMax / 2, niceMax].filter((v) => Number.isInteger(v)))];
  const labelEvery = Math.ceil(rows.length / Math.max(3, Math.floor(W / 80)));
  return (
    <div ref={box} className="relative">
      <Legend series={series} />
      <svg viewBox={`0 0 ${W} ${H}`} width={W} height={H} className="block" onMouseLeave={() => setHover(null)}>
        {ticks.map((t) => (
          <g key={t}>
            <line x1={PAD.l} x2={W - PAD.r} y1={y(t)} y2={y(t)} stroke="var(--border)" strokeWidth={1} />
            <text x={PAD.l - 6} y={y(t) + 3} textAnchor="end" fontSize={10} fill="var(--muted)">{t}</text>
          </g>
        ))}
        {rows.map((r, i) => {
          const cx = PAD.l + step * i + step / 2;
          let acc = 0;
          return (
            <g key={i}>
              <rect x={PAD.l + step * i} y={PAD.t} width={step} height={ih} fill="transparent" onMouseEnter={() => setHover(i)} />
              {hover === i && <rect x={PAD.l + step * i} y={PAD.t} width={step} height={ih} fill="var(--hover)" opacity={0.5} pointerEvents="none" />}
              {series.map((s, si) => {
                const v = Number(r[s.key]) || 0;
                if (!v) return null;
                const top = y(acc + v);
                const h = y(acc) - top - (acc > 0 ? 2 : 0); // 2px gap between stacked segments
                acc += v;
                const isTop = series.slice(si + 1).every((o) => !(Number(r[o.key]) || 0));
                return <rect key={s.key} x={cx - bw / 2} y={top} width={bw} height={Math.max(1, h)} rx={isTop ? 2 : 0} fill={s.color} pointerEvents="none" />;
              })}
              {i % labelEvery === 0 && <text x={cx} y={H - 5} textAnchor="middle" fontSize={10} fill="var(--muted)">{xLabel(r)}</text>}
            </g>
          );
        })}
        <line x1={PAD.l} x2={W - PAD.r} y1={y(0)} y2={y(0)} stroke="var(--muted)" strokeWidth={1} opacity={0.5} />
      </svg>
      {hover !== null && (
        <Tip x={PAD.l + step * hover + step / 2} y={y(totals[hover]) + 24}>
          <div className="mb-0.5 font-medium">{xLabel(rows[hover])}</div>
          {series.map((s) => (
            <div key={s.key} className="flex items-center gap-1.5"><span className="h-2 w-2 rounded-sm" style={{ background: s.color }} /><span className="flex-1 text-muted">{s.label}</span><span className="tabular-nums">{Number(rows[hover][s.key]) || 0}{unit}</span></div>
          ))}
        </Tip>
      )}
    </div>
  );
}

/** The line through the readings: broken where nothing was read for longer than gapMs. */
export function stepPath(points: { t: string; v: number }[], x: (t: number) => number, y: (v: number) => number, to: number, gapMs: number): string {
  let d = "";
  points.forEach((p, i) => {
    const t = Date.parse(p.t);
    const prev = i ? Date.parse(points[i - 1].t) : NaN;
    if (i && t - prev <= gapMs) d += `H${x(t)}V${y(p.v)}`;
    else d += `${i ? `H${x(prev + gapMs)}` : ""}M${x(t)},${y(p.v)}`;
  });
  if (points.length) d += `H${x(Math.min(to, Date.parse(points[points.length - 1].t) + gapMs))}`;
  return d;
}

/** Lines over time on a 0..100 scale (usage % left). Points are real readings only; no smoothing. */
export function PercentLines({ series, from, to, height = 170, gapMs = 24 * 3_600_000 }: { series: (Series & { points: { t: string; v: number }[] })[]; from: number; to: number; height?: number; /** A reading counts for this long; longer without a new one is drawn as a gap. */ gapMs?: number }) {
  const [hx, setHx] = useState<number | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const W = useWidth(box);
  const H = height;
  const iw = W - PAD.l - PAD.r;
  const ih = H - PAD.t - PAD.b;
  const x = (t: number) => PAD.l + ((t - from) / Math.max(1, to - from)) * iw;
  const y = (v: number) => PAD.t + ih - (v / 100) * ih;
  const nearest = (s: (typeof series)[number], t: number) => {
    let best: { t: string; v: number } | null = null;
    for (const p of s.points) if (Date.parse(p.t) <= t) best = p;
    return best && t - Date.parse(best.t) <= gapMs ? best : null;
  };
  const tHover = hx === null ? null : from + ((hx - PAD.l) / iw) * (to - from);
  const dates = [from, (from + to) / 2, to];
  return (
    <div ref={box} className="relative">
      <Legend series={series} />
      <svg
        viewBox={`0 0 ${W} ${H}`}
        width={W}
        height={H}
        className="block"
        onMouseMove={(e) => {
          const r = (e.currentTarget as SVGSVGElement).getBoundingClientRect();
          const vx = ((e.clientX - r.left) / r.width) * W;
          setHx(vx >= PAD.l && vx <= W - PAD.r ? vx : null);
        }}
        onMouseLeave={() => setHx(null)}
      >
        {[0, 50, 100].map((t) => (
          <g key={t}>
            <line x1={PAD.l} x2={W - PAD.r} y1={y(t)} y2={y(t)} stroke="var(--border)" strokeWidth={1} />
            <text x={PAD.l - 6} y={y(t) + 3} textAnchor="end" fontSize={10} fill="var(--muted)">{t}%</text>
          </g>
        ))}
        {dates.map((d, i) => (
          <text key={i} x={x(d)} y={H - 5} textAnchor={i === 0 ? "start" : i === 2 ? "end" : "middle"} fontSize={10} fill="var(--muted)">
            {new Date(d).toLocaleDateString(undefined, { month: "short", day: "numeric" })}
          </text>
        ))}
        {series.map((s) =>
          s.points.length ? (
            <g key={s.key}>
              {/* Step line: a reading holds until the next one, or until it's too old to say anything. */}
              <path
                d={stepPath(s.points, x, y, to, gapMs)}
                fill="none"
                stroke={s.color}
                strokeWidth={2}
                strokeLinejoin="round"
              />
              {s.points.length < 40 && s.points.map((p, i) => <circle key={i} cx={x(Date.parse(p.t))} cy={y(p.v)} r={3} fill={s.color} stroke="var(--panel)" strokeWidth={2} />)}
            </g>
          ) : null,
        )}
        {hx !== null && <line x1={hx} x2={hx} y1={PAD.t} y2={PAD.t + ih} stroke="var(--muted)" strokeWidth={1} strokeDasharray="3 3" />}
      </svg>
      {hx !== null && tHover !== null && (
        <Tip x={hx} y={40}>
          <div className="mb-0.5 font-medium">{new Date(tHover).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}</div>
          {series.map((s) => {
            const p = nearest(s, tHover);
            return (
              <div key={s.key} className="flex items-center gap-1.5"><span className="h-2 w-2 rounded-sm" style={{ background: s.color }} /><span className="flex-1 text-muted">{s.label}</span><span className="tabular-nums">{p ? `${Math.round(p.v)}%` : "no reading"}</span></div>
            );
          })}
        </Tip>
      )}
    </div>
  );
}
