/** A domain's traffic as one line. Stretches to its box; the shape is the status. */
export function Trace({ data, err, height = 28, className }: { data: number[]; err?: boolean; height?: number; className?: string }) {
  const w = 200;
  const max = Math.max(...data);
  const min = Math.min(...data);
  const span = max - min || 1;
  const d = data
    .map((v, i) => `${i ? "L" : "M"}${((i / (data.length - 1)) * w).toFixed(1)} ${(height - 2 - ((v - min) / span) * (height - 4)).toFixed(1)}`)
    .join(" ");
  return (
    <svg viewBox={`0 0 ${w} ${height}`} preserveAspectRatio="none" className={className} style={{ height }} aria-hidden>
      <path d={d} fill="none" stroke={err ? "var(--err)" : "var(--ink)"} strokeOpacity={err ? 1 : 0.55} strokeWidth={1.4} vectorEffect="non-scaling-stroke" strokeLinejoin="round" />
    </svg>
  );
}
