import { cn } from "@/lib/format";

export function Sparkline({
  data,
  width = 120,
  height = 32,
  tone = "ink",
  fill = true,
  className,
}: {
  data: number[];
  width?: number;
  height?: number;
  tone?: "ink" | "accent" | "err";
  fill?: boolean;
  className?: string;
}) {
  if (data.length < 2) return null;
  const max = Math.max(...data);
  const min = Math.min(...data);
  const span = max - min || 1;
  const step = width / (data.length - 1);
  const pts = data.map((v, i) => [i * step, height - 2 - ((v - min) / span) * (height - 4)]);
  const d = pts.map(([x, y], i) => `${i ? "L" : "M"}${x.toFixed(1)} ${y.toFixed(1)}`).join(" ");
  const color = tone === "accent" ? "var(--accent)" : tone === "err" ? "var(--err)" : "var(--ink)";

  return (
    <svg
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      className={cn("block overflow-visible", className)}
      aria-hidden
    >
      {fill && (
        <path d={`${d} L${width} ${height} L0 ${height} Z`} fill={color} opacity={0.06} />
      )}
      <path d={d} fill="none" stroke={color} strokeWidth={1.25} strokeLinejoin="round" />
    </svg>
  );
}

export function Meter({ value, tone = "ink" }: { value: number; tone?: "ink" | "accent" | "err" | "ok" }) {
  const color =
    tone === "accent" ? "bg-accent" : tone === "err" ? "bg-err" : tone === "ok" ? "bg-ok" : "bg-ink";
  return (
    <div className="h-1 w-full overflow-hidden rounded-full bg-surface-2" aria-hidden>
      <div className={cn("h-full rounded-full transition-[width] duration-300", color)} style={{ width: `${Math.min(100, Math.max(0, value))}%` }} />
    </div>
  );
}
