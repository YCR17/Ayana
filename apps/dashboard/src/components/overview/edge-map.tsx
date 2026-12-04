"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import type { Domain } from "@/lib/types";
import { fmtInt, fmtPct, fmtRps } from "@/lib/format";
import { MotionToggle } from "@/components/ui/motion-toggle";

/*
  Compact edge map, built for hundreds of sites:
  visitors → edge → the busiest sites, the rest folded into one "others" lane.
  Line width = requests per second; red = server errors. Route detail lives in Topology.
*/

const SHOWN = 6;
const W = 860;
const ROW = 30;
const TOP = 14;
const X = { src: 118, gate: 230, dom: 380, bar: 610, end: W };

type Lane = { id: string; label: string; rps: number; err: number; href: string; others?: number };

function lanes(domains: Domain[]): Lane[] {
  const sorted = [...domains].sort((a, b) => b.stats.rps - a.stats.rps);
  const top = sorted.slice(0, SHOWN).map((d) => ({ id: d.id, label: d.host, rps: d.stats.rps, err: d.stats.error_pct, href: `/sites/${d.id}` }));
  const rest = sorted.slice(SHOWN);
  if (rest.length) {
    const rps = rest.reduce((a, d) => a + d.stats.rps, 0);
    const err = rest.reduce((a, d) => a + d.stats.error_pct * d.stats.rps, 0) / Math.max(1, rps);
    top.push({ id: "others", label: `${rest.length} more sites`, rps, err, href: "/sites", others: rest.length } as Lane);
  }
  return top;
}

const y = (i: number) => TOP + i * ROW;
const curve = (x1: number, y1: number, x2: number, y2: number) => {
  const mx = (x1 + x2) / 2;
  return `M${x1} ${y1} C${mx} ${y1} ${mx} ${y2} ${x2} ${y2}`;
};

export function EdgeMap({ domains }: { domains: Domain[] }) {
  const [hover, setHover] = useState<string | null>(null);
  const [live, setLive] = useState(true);
  const router = useRouter();

  const rows = lanes(domains);
  if (rows.length === 0) return <p className="py-10 text-center text-muted">No sites yet. Add one to see its traffic here.</p>;
  const H = TOP * 2 + (rows.length - 1) * ROW + 34;
  const maxRps = Math.max(1, ...rows.map((r) => r.rps));
  const total = domains.reduce((a, d) => a + d.stats.rps, 0);
  const blocked = domains.reduce((a, d) => a + d.waf_blocked_24h, 0);
  const srcY = (y(0) + y(rows.length - 1)) / 2;
  const width = (rps: number) => 1.5 + 7 * Math.sqrt(rps / maxRps);
  const focus = rows.find((r) => r.id === hover);

  return (
    <figure className="relative m-0">
      <MotionToggle running={live} onToggle={() => setLive((l) => !l)} className="absolute -top-12 right-0 z-[1]" />

      <svg viewBox={`0 0 ${W} ${H}`} className="block h-auto w-full" role="img" aria-label={`Traffic: ${fmtInt(total)} requests per second; busiest ${rows.length} lanes shown`}>
        {/* total, or the hovered lane */}
        <text x={0} y={srcY + 4} fontSize={30} fontWeight={450} fill="var(--ink)" style={{ fontStretch: "112%", letterSpacing: "-0.04em" }}>
          {fmtRps(focus ? focus.rps : total)}
        </text>
        <text x={0} y={srcY + 24} fontSize={12.5} fill={focus && focus.err >= 2 ? "var(--err)" : "var(--muted)"}>
          {focus ? `req/s · ${fmtPct(focus.err)} errors` : "req/s"}
        </text>

        {rows.map((r, i) => {
          const alarm = r.err >= 2;
          const w = width(r.rps);
          const share = r.rps / maxRps;
          return (
            <g
              key={r.id}
              opacity={hover && hover !== r.id ? 0.2 : 1}
              style={{ transition: "opacity 180ms var(--ease)", cursor: "pointer" }}
              onMouseEnter={() => setHover(r.id)}
              onMouseLeave={() => setHover(null)}
              onClick={() => router.push(r.href)}
            >
              {/* invisible hit area for the whole lane */}
              <rect x={X.gate} y={y(i) - ROW / 2} width={W - X.gate} height={ROW} fill="transparent" />
              {[curve(X.src, srcY, X.gate, y(i)), `M${X.gate + 6} ${y(i)} H${X.dom - 10}`].map((d, k) => (
                <g key={k}>
                  <path d={d} fill="none" stroke={alarm && k === 1 ? "var(--err)" : "#dcdcd8"} strokeOpacity={alarm && k === 1 ? 0.55 : 1} strokeWidth={w} strokeLinecap="round" strokeDasharray={r.others ? "4 5" : undefined} />
                  <path
                    d={d}
                    fill="none"
                    stroke={alarm && k === 1 ? "var(--err)" : "var(--accent)"}
                    strokeWidth={Math.min(2.5, w)}
                    strokeLinecap="round"
                    strokeDasharray="4 20"
                    className="edge-flow"
                    style={{ animationPlayState: live ? "running" : "paused", animationDuration: `${Math.max(0.5, 1.8 - share * 1.2).toFixed(2)}s` }}
                  />
                </g>
              ))}
              <text x={X.dom} y={y(i) + 4.5} fontSize={14} fontWeight={500} fill={r.others ? "var(--muted)" : alarm ? "var(--err)" : "var(--ink)"}>
                {r.label}
              </text>
              {/* share of all traffic, as a bar */}
              <rect x={X.bar} y={y(i) - 3} width={X.end - X.bar - 70} height={6} rx={3} fill="var(--surface-2)" />
              <rect x={X.bar} y={y(i) - 3} width={Math.max(4, (r.rps / Math.max(total, 1)) * (X.end - X.bar - 70))} height={6} rx={3} fill={alarm ? "var(--err)" : r.others ? "var(--faint)" : "var(--accent)"} />
              <text x={X.end} y={y(i) + 4.5} fontSize={13} textAnchor="end" fill="var(--ink-2)" style={{ fontVariantNumeric: "tabular-nums" }}>
                {fmtRps(r.rps)}/s
              </text>
            </g>
          );
        })}

        {/* the edge, with what it turned away */}
        <rect x={X.gate} y={y(0) - 10} width={6} height={y(rows.length - 1) - y(0) + 20} rx={3} fill="var(--ink)" />
        {blocked > 0 && (
          <>
            <path d={`M${X.gate + 3} ${y(rows.length - 1) + 10} C${X.gate + 3} ${H - 6} ${X.gate + 20} ${H - 8} ${X.gate + 44} ${H - 8}`} fill="none" stroke="var(--err)" strokeWidth={2} strokeDasharray="2 5" strokeLinecap="round" />
            <text x={X.gate + 52} y={H - 4} fontSize={12.5} fill="var(--err)" fontWeight={500}>
              {fmtInt(blocked)} blocked today
            </text>
          </>
        )}
      </svg>
    </figure>
  );
}
