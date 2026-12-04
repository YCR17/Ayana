import { cn } from "@/lib/format";

/* Small chart kit: plain SVG, no library. Colours come from the system tokens. */

export const seriesColors = ["var(--accent)", "#0f172a", "#7c8aa5", "#c3cad6", "#e2b04a"];

/** A soft surface that holds one chart or one figure. */
export function Tile({ title, action, children, className }: { title?: React.ReactNode; action?: React.ReactNode; children: React.ReactNode; className?: string }) {
  return (
    <section className={cn("tile flex min-w-0 flex-col", className)}>
      {(title || action) && (
        <div className="mb-4 flex items-center justify-between gap-4">
          {title && <h2 className="text-[14px] font-medium text-ink-2">{title}</h2>}
          {action}
        </div>
      )}
      {children}
    </section>
  );
}

function pathOf(values: number[], w: number, h: number, max: number, min = 0) {
  const span = max - min || 1;
  return values.map((v, i) => `${i ? "L" : "M"}${((i / (values.length - 1)) * w).toFixed(2)} ${(h - ((v - min) / span) * h).toFixed(2)}`).join(" ");
}

/** Area under a line, filled softly. */
export function Spark({ data, color = "var(--accent)", height = 44, className = "w-full" }: { data: number[]; color?: string; height?: number; className?: string }) {
  const w = 200;
  const max = Math.max(...data) * 1.08;
  const min = Math.min(...data) * 0.9;
  const line = pathOf(data, w, height, max, min);
  return (
    <svg viewBox={`0 0 ${w} ${height}`} preserveAspectRatio="none" className={cn("block", className)} style={{ height }} aria-hidden>
      <path d={`${line} L${w} ${height} L0 ${height} Z`} fill={color} opacity={0.12} />
      <path d={line} fill="none" stroke={color} strokeWidth={1.6} vectorEffect="non-scaling-stroke" strokeLinejoin="round" />
    </svg>
  );
}

/** A figure with its label and its own small chart. */
export function StatTile({ label, value, unit, delta, data, color, children }: { label: string; value: React.ReactNode; unit?: string; delta?: { text: string; good: boolean }; data?: number[]; color?: string; children?: React.ReactNode }) {
  return (
    <div className="tile flex min-w-0 flex-col justify-between gap-4 overflow-hidden">
      <div>
        <div className="flex items-center justify-between gap-2">
          <span className="text-[13px] text-muted">{label}</span>
          {delta && <span className={cn("text-[12.5px] font-medium", delta.good ? "text-ok" : "text-err")}>{delta.text}</span>}
        </div>
        <div className="mt-2 flex items-baseline gap-1.5">
          <span className="figure text-[34px] leading-none">{value}</span>
          {unit && <span className="text-[14px] text-muted">{unit}</span>}
        </div>
      </div>
      {data && <Spark data={data} color={color} className="-mx-[22px] -mb-5 w-[calc(100%+44px)]" />}
      {children}
    </div>
  );
}

/** Stacked areas over time, one per series. */
export function StackedArea({ series, labels, height = 220 }: { series: { name: string; values: number[] }[]; labels: string[]; height?: number }) {
  const w = 600;
  const n = series[0].values.length;
  const tops: number[][] = [];
  const acc = new Array(n).fill(0);
  series.forEach((s) => {
    s.values.forEach((v, i) => (acc[i] += v));
    tops.push([...acc]);
  });
  const max = Math.max(...acc) * 1.1;
  const y = (v: number) => height - (v / max) * height;
  const x = (i: number) => (i / (n - 1)) * w;

  return (
    <div>
      <svg viewBox={`0 0 ${w} ${height}`} preserveAspectRatio="none" className="block w-full" style={{ height }} role="img" aria-label="Traffic by domain over 24 hours">
        {[0.25, 0.5, 0.75].map((g) => (
          <line key={g} x1={0} x2={w} y1={height * g} y2={height * g} stroke="var(--line-strong)" strokeDasharray="2 4" vectorEffect="non-scaling-stroke" />
        ))}
        {tops
          .map((top, si) => {
            const bottom = si === 0 ? new Array(n).fill(0) : tops[si - 1];
            const up = top.map((v, i) => `${i ? "L" : "M"}${x(i)} ${y(v)}`).join(" ");
            const down = bottom.map((v, i) => `L${x(n - 1 - i)} ${y(bottom[n - 1 - i])}`).join(" ");
            return (
              <g key={series[si].name}>
                <path d={`${up} ${down} Z`} fill={seriesColors[si % seriesColors.length]} opacity={si === 0 ? 0.9 : 0.75} />
              </g>
            );
          })
          .reverse()}
      </svg>
      <div className="num mt-2 flex justify-between text-[12px] text-faint">
        {labels.map((l) => (
          <span key={l}>{l}</span>
        ))}
      </div>
      <ul className="mt-4 flex flex-wrap gap-x-5 gap-y-1.5 text-[13px] text-ink-2">
        {series.map((s, i) => (
          <li key={s.name} className="flex items-center gap-2">
            <span className="h-2.5 w-4 rounded-[3px]" style={{ background: seriesColors[i % seriesColors.length] }} />
            {s.name}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** A ring split into parts, with the total in the middle. */
export function Donut({ parts, center, sub, size = 168 }: { parts: { name: string; value: number; color: string }[]; center: React.ReactNode; sub?: string; size?: number }) {
  const total = parts.reduce((a, p) => a + p.value, 0) || 1;
  const r = 42;
  const c = 2 * Math.PI * r;
  const lens = parts.map((p) => (p.value / total) * c);
  const starts = lens.map((_, i) => lens.slice(0, i).reduce((a, b) => a + b, 0));
  return (
    <div className="flex flex-wrap items-center gap-6">
      <div className="relative shrink-0" style={{ width: size, height: size }}>
        <svg viewBox="0 0 100 100" className="size-full -rotate-90" aria-hidden>
          <circle cx={50} cy={50} r={r} fill="none" stroke="var(--surface-2)" strokeWidth={12} />
          {parts.map((p, i) => (
            <circle key={p.name} cx={50} cy={50} r={r} fill="none" stroke={p.color} strokeWidth={12} strokeDasharray={`${Math.max(0, lens[i] - 1.2)} ${c}`} strokeDashoffset={-starts[i]} />
          ))}
        </svg>
        <div className="absolute inset-0 grid place-items-center text-center">
          <div>
            <div className="figure text-[26px] leading-none">{center}</div>
            {sub && <div className="mt-1 text-[12px] text-muted">{sub}</div>}
          </div>
        </div>
      </div>
      <ul className="flex min-w-[140px] flex-1 flex-col gap-2.5 text-[13.5px]">
        {parts.map((p) => (
          <li key={p.name} className="flex items-center gap-2.5">
            <span className="h-2.5 w-4 shrink-0 rounded-[3px]" style={{ background: p.color }} />
            <span className="flex-1 text-ink-2">{p.name}</span>
            <span className="num font-medium">{Math.round((p.value / total) * 100)}%</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Ranked horizontal bars. */
export function BarList({ items, color = "var(--ink)", format = (v: number) => String(v) }: { items: { name: string; value: number; hint?: string }[]; color?: string; format?: (v: number) => string }) {
  const max = Math.max(...items.map((i) => i.value)) || 1;
  return (
    <ul className="flex flex-col gap-3">
      {items.map((i) => (
        <li key={i.name} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1.5">
          <span className="truncate text-[13.5px] text-ink-2">
            {i.name}
            {i.hint && <span className="ml-2 text-faint">{i.hint}</span>}
          </span>
          <span className="num text-[13.5px] font-medium">{format(i.value)}</span>
          <span className="col-span-2 h-1.5 overflow-hidden rounded-full bg-surface-2">
            <span className="block h-full rounded-full" style={{ width: `${(i.value / max) * 100}%`, background: color }} />
          </span>
        </li>
      ))}
    </ul>
  );
}
