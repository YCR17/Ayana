"use client";

import { memo } from "react";
import { create } from "zustand";
import { BaseEdge, EdgeLabelRenderer, getBezierPath, Handle, Position, type EdgeProps, type NodeProps } from "@xyflow/react";
import {
  Braces,
  Cloud,
  CornerUpRight,
  Database,
  EyeOff,
  Gauge,
  Globe,
  KeyRound,
  Laptop,
  Link2,
  Lock,
  Network,
  Plus,
  Server,
  ShieldCheck,
  Users,
  X,
  type LucideIcon,
} from "lucide-react";
import { cn, fmtMs, fmtPct, fmtRps } from "@/lib/format";
import { forwards, SITE_W, stepFamily, stepLabel, type TopoEdge, type TopoNode } from "./model";
import { familyTone, matchIcon, stepIcon } from "./panels";

/*
  How the map looks: sites and destinations drawn as devices on a dotted workspace, route steps
  coloured by what they are for, and requests as small packets travelling along the cables.
*/

/** One switch for every moving packet on the Topology canvas; off from the start for reduced motion. */
export const useTopoMotion = create<{ live: boolean; toggle: () => void }>()((set) => ({
  live: typeof window === "undefined" || !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches,
  toggle: () => set((s) => ({ live: !s.live })),
}));

type Slot = "tls" | "rate_limit" | "geo_ip" | "waf" | "auth" | "cache" | "sanitizer";

/** What a node can ask the page to do; set by the page so nodes stay plain views. */
export const useTopoActions = create<{
  openCheck: (siteId: string, slot: Slot) => void;
  /** open the site's panel at its "Add a step" choices */
  openSteps: (siteId: string) => void;
  /** a note's text changed (on blur) */
  editNote: (id: string, text: string) => void;
}>()(() => ({ openCheck: () => {}, openSteps: () => {}, editNote: () => {} }));

/** The "+" on a site card: the step choices open in the site's popup, which always fits on screen. */
function AddStep({ siteId }: { siteId: string }) {
  const open = useTopoActions((a) => a.openSteps);
  return (
    <button
      type="button"
      aria-label="Add a route step"
      title="Add a route step"
      onClick={(e) => {
        e.stopPropagation();
        open(siteId);
      }}
      className="nodrag grid size-7 shrink-0 place-items-center rounded-lg text-muted transition-colors hover:bg-surface hover:text-ink"
    >
      <Plus size={15} />
    </button>
  );
}

const hidden = "!pointer-events-none !opacity-0";

const accessMeta: Record<string, { icon: LucideIcon; word: string }> = {
  tunnel: { icon: Cloud, word: "Tunnel" },
  direct: { icon: Globe, word: "Direct" },
  local: { icon: Network, word: "Local" },
};

// The fixed pipeline, in the order a request meets it. `stat` is the engine's per-check count
// (stats.checks) and `verb` says what that count means.
const checks: { key: Slot; icon: LucideIcon; word: string; stat?: string; verb?: string; stop?: boolean }[] = [
  { key: "tls", icon: Lock, word: "HTTPS" },
  { key: "rate_limit", icon: Gauge, word: "Rate limit", stat: "rate_limit", verb: "slowed down", stop: true },
  { key: "geo_ip", icon: Globe, word: "Countries", stat: "geo_ip", verb: "blocked", stop: true },
  { key: "waf", icon: ShieldCheck, word: "Firewall", stat: "waf", verb: "blocked", stop: true },
  { key: "auth", icon: KeyRound, word: "Login", stat: "auth", verb: "refused", stop: true },
  { key: "cache", icon: Database, word: "Cache", stat: "cache_hit", verb: "answered from the cache" },
  { key: "sanitizer", icon: EyeOff, word: "Clean errors", stat: "cleaned", verb: "cleaned" },
];

/** Where the check cable runs across the card; the card's handles sit on it, so cables join it. */
export const SITE_CABLE_Y = 68; // 12 padding + 32 header + 10 gap + half the 28 px cable row

/* ---------------- packets ---------------- */

/** Seconds a packet takes along a cable: busier cables run faster. */
const packetSeconds = (rps: number) => Math.min(4.2, Math.max(1.3, 4.2 - 0.95 * Math.log10(rps + 1)));

/**
 * Requests as packets travelling along a path, like a network simulator: one to four of them,
 * more and faster as the cable gets busier. Nothing moves while motion is paused.
 */
function Packets({ path, rps, tone, faint }: { path: string; rps: number; tone: string; faint?: boolean }) {
  const live = useTopoMotion((s) => s.live);
  if (!live || rps <= 0) return null;
  const n = rps >= 50 ? 4 : rps >= 10 ? 3 : rps >= 1 ? 2 : 1;
  const dur = packetSeconds(rps);
  return (
    <g className="pointer-events-none" opacity={faint ? 0.5 : 1}>
      {Array.from({ length: n }, (_, i) => (
        <rect key={i} x={-5} y={-3} width={10} height={6} rx={2} fill={tone} stroke="#fff" strokeWidth={1.2}>
          <animateMotion dur={`${dur.toFixed(2)}s`} repeatCount="indefinite" rotate="auto" path={path} begin={`${((-i * dur) / n).toFixed(2)}s`} />
        </rect>
      ))}
    </g>
  );
}

/* ---------------- sites ---------------- */

/**
 * The checks as a cable: the visitor's request comes in on the left, runs past every check in
 * order and leaves on the right into the route. A check that is on is a stop on the cable;
 * one that is off is a hollow ring the cable passes. Each stop shows what it did in the last
 * minute; hover for words, click to inspect and change it.
 */
function CheckCable({ site, readOnly }: { site: NonNullable<TopoNode["data"]["site"]>; readOnly?: boolean }) {
  const openCheck = useTopoActions((a) => a.openCheck);
  const rps = site.stats?.rps ?? 0;
  const counts = site.stats?.checks ?? {};
  const on = (k: Slot) => (k === "tls" ? site.cert?.mode !== "none" && !!site.cert?.mode : !!site.pipeline?.[k]?.enabled);
  const busy = rps > 0;
  const routed = site.routes.edges.length > 0;
  // From one edge of the card to the other (on the right only when the route goes somewhere).
  const w = routed ? SITE_W - 2 : SITE_W - 16;
  return (
    <div className="relative h-7">
      <div aria-hidden className={cn("pointer-events-none absolute top-1/2 -left-3.5 h-1.5 -translate-y-1/2", routed ? "-right-3.5" : "right-0")}>
        <svg className="block size-full overflow-visible">
          <line x1="0" y1="3" x2="100%" y2="3" stroke={busy ? "#c4c4bf" : "#dcdcd8"} strokeWidth={busy ? 3 : 1.5} strokeLinecap="round" />
          {busy && <line x1="0" y1="3" x2="100%" y2="3" stroke="rgba(255,255,255,0.7)" strokeWidth={1} />}
          <Packets path={`M0,3 H${w}`} rps={rps} tone="var(--accent)" />
        </svg>
      </div>
      <span className="nodrag relative flex h-full items-center justify-between" role="group" aria-label="Checks, in order">
        {checks.map((c, i) => {
          const isOn = on(c.key);
          const n = c.stat ? (counts[c.stat] ?? 0) : 0;
          const tip = `${c.word} · ${isOn ? "on" : "off"}${c.stat && isOn ? ` · ${n} ${c.verb} in the last minute` : ""}${readOnly ? "" : " · click to inspect"}`;
          return (
            <button
              key={c.key}
              type="button"
              aria-label={tip}
              onClick={(e) => {
                e.stopPropagation();
                openCheck(site.id, c.key);
              }}
              className={cn("tip relative grid size-[24px] place-items-center rounded-full transition-transform duration-150 hover:-translate-y-px", i < 2 ? "tip--start" : i > checks.length - 3 ? "tip--end" : "")}
            >
              <span
                className={cn(
                  "grid size-full place-items-center rounded-full transition-colors",
                  isOn ? "bg-ink text-white shadow-[0_0_0_3px_var(--bg)] hover:bg-accent" : "border-[1.5px] border-dashed border-line-strong bg-bg text-faint hover:border-ink hover:text-ink",
                )}
              >
                <c.icon size={11.5} strokeWidth={2} />
              </span>
              {isOn && n > 0 && (
                <span
                  className={cn(
                    "num pointer-events-none absolute -top-2 -right-2 min-w-[16px] rounded-full px-1 text-[9.5px] leading-[15px] font-semibold text-white shadow-[0_0_0_2px_var(--bg)]",
                    c.stop ? "bg-err" : "bg-accent",
                  )}
                >
                  {n > 999 ? "999+" : n}
                </span>
              )}
              <span className="tip__body">{tip}</span>
            </button>
          );
        })}
      </span>
    </div>
  );
}

/** The last minute of requests a second, as a small line: is it busy, is it changing. */
function Spark({ series, err }: { series?: number[]; err?: boolean }) {
  const ys = (series ?? []).slice(-40);
  const W = 56;
  const H = 18;
  if (ys.length < 2 || !ys.some((v) => v > 0)) return <span aria-hidden className="block h-px w-[56px] bg-line-strong" />;
  const max = Math.max(...ys, 1);
  const pts = ys.map((v, i) => [(i / (ys.length - 1)) * W, H - 2 - (v / max) * (H - 4)] as const);
  const line = pts.map(([x, y], i) => `${i ? "L" : "M"}${x.toFixed(1)},${y.toFixed(1)}`).join(" ");
  const color = err ? "var(--err)" : "var(--accent)";
  return (
    <svg aria-hidden width={W} height={H} className="shrink-0 overflow-visible">
      <path d={`${line} L${W},${H} L0,${H} Z`} fill={color} opacity={0.1} />
      <path d={line} fill="none" stroke={color} strokeWidth={1.5} strokeLinejoin="round" strokeLinecap="round" />
      <circle cx={pts[pts.length - 1][0]} cy={pts[pts.length - 1][1]} r={2.2} fill={color} />
    </svg>
  );
}

// Outline, not shadow: the cards already use box-shadow for depth.
const ring: Record<string, string> = {
  added: "outline-[3px] outline-offset-2 outline-ok outline-solid",
  changed: "outline-[3px] outline-offset-2 outline-accent outline-solid",
  removed: "outline-[3px] outline-offset-2 outline-err outline-solid",
};

const card = "border-line-strong shadow-[0_1px_2px_rgba(17,17,17,0.04),0_10px_24px_-6px_rgba(17,17,17,0.1)]";
const cardHot = "border-ink shadow-[0_2px_4px_rgba(17,17,17,0.06),0_16px_34px_-8px_rgba(17,17,17,0.24)]";

export const SiteNode = memo(function SiteNode({ data }: NodeProps<TopoNode>) {
  const s = data.site!;
  const acc = accessMeta[s.access ?? "direct"] ?? accessMeta.direct;
  const err = (s.stats?.error_pct ?? 0) >= 2;
  const stopped = ["rate_limit", "geo_ip", "waf", "auth", "loop"].reduce((a, k) => a + (s.stats?.checks?.[k] ?? 0), 0);
  return (
    <div
      className={cn(
        "node-card rounded-2xl border bg-bg px-3.5 pt-3 pb-2.5 transition-[opacity,box-shadow,border-color,transform] duration-200 hover:-translate-y-0.5",
        data.hot ? cardHot : card,
        data.pending && "border-accent",
        data.changed && ring[data.changed],
        data.dim && "opacity-20",
      )}
      style={{ width: SITE_W }}
    >
      <Handle type="target" position={Position.Left} isConnectable={false} className={hidden} style={{ top: SITE_CABLE_Y }} />
      <div className="flex h-8 items-center gap-2.5">
        <span className={cn("grid size-8 shrink-0 place-items-center rounded-[10px] text-white", err ? "bg-err" : "bg-ink")}>
          <acc.icon size={15} strokeWidth={1.7} />
        </span>
        <span className="min-w-0 flex-1">
          <span className={cn("block truncate text-[14px] leading-tight font-semibold", err && "text-err")}>{s.host}</span>
          <span className="block truncate text-[11.5px] text-muted">
            {acc.word}
            {s.routes.edges.length === 0 ? " · no route yet" : ""}
            {data.pending ? " · edited" : ""}
          </span>
        </span>
        {!data.readOnly && <AddStep siteId={s.id} />}
      </div>
      <div className="mt-2.5">
        <CheckCable site={s} readOnly={data.readOnly} />
      </div>
      <div className="mt-1.5 flex h-5 items-center gap-2.5 text-[11.5px] text-muted">
        <span>
          <span className="num text-[13px] font-semibold text-ink">{fmtRps(s.stats?.rps ?? 0)}</span>/s
        </span>
        {(s.stats?.p95_ms ?? 0) > 0 && <span className="num">{fmtMs(Math.round(s.stats!.p95_ms))}</span>}
        <span className={cn("num", err && "font-semibold text-err")}>{fmtPct(s.stats?.error_pct ?? 0)}</span>
        {stopped > 0 && <span className="num font-medium text-err">{stopped} stopped</span>}
        <span className="ml-auto">
          <Spark series={s.stats?.series} err={err} />
        </span>
      </div>
      <Handle type="source" position={Position.Right} isConnectable={!data.readOnly} className="!size-3 !border-2 !border-bg !bg-ink" style={{ top: SITE_CABLE_Y }} />
    </div>
  );
});

/* ---------------- destinations ---------------- */

const targetIcon: Record<string, LucideIcon> = { service: Server, address: Link2, tunnel: Laptop, mock: Braces, redirect: CornerUpRight };
const healthLed: Record<string, string> = { healthy: "bg-ok", down: "bg-err", degraded: "bg-warn", unknown: "bg-faint" };
const healthWord: Record<string, string> = { healthy: "up", down: "down", degraded: "breaker open", unknown: "not checked" };

export const TargetNode = memo(function TargetNode({ data }: NodeProps<TopoNode>) {
  const t = data.target!;
  const Icon = targetIcon[t.kind];
  const down = t.health === "down" || !!data.whatIf;
  const shaky = t.health === "degraded";
  const own = t.kind === "mock" || t.kind === "redirect";
  return (
    <div
      className={cn(
        "node-card flex w-[236px] items-center gap-3 rounded-2xl border bg-bg py-2 pr-3.5 pl-2 transition-[opacity,box-shadow,border-color,transform] duration-200 hover:-translate-y-0.5",
        data.hot ? cardHot : card,
        down && "border-err",
        shaky && "border-warn",
        data.changed && ring[data.changed],
        data.dim && "opacity-20",
      )}
    >
      <Handle type="target" position={Position.Left} isConnectable={!data.readOnly} className="!size-3 !border-2 !border-bg !bg-ink" />
      <span
        className={cn(
          "relative grid size-10 shrink-0 place-items-center rounded-xl",
          down ? "bg-err text-white" : shaky ? "bg-warn text-white" : t.kind === "service" ? "bg-ink text-white" : t.kind === "tunnel" ? "bg-accent-soft text-accent" : "bg-surface-2 text-ink-2",
        )}
      >
        <Icon size={17} strokeWidth={1.6} />
        {/* a status light, like the one on a switch port; it never blinks */}
        {!own && <span title={data.whatIf ? "pretended down" : healthWord[t.health]} className={cn("absolute -right-1 -bottom-1 size-3.5 rounded-full border-[2.5px] border-bg", data.whatIf ? "bg-err" : healthLed[t.health])} />}
      </span>
      <span className="min-w-0 flex-1">
        <span className={cn("block truncate text-[13.5px] leading-tight font-semibold", down && "text-err", shaky && "text-warn")}>{t.label}</span>
        {data.whatIf ? (
          <span className="block truncate text-[11.5px] text-err">What if it were down</span>
        ) : data.probe ? (
          <span className={cn("num block truncate text-[11.5px]", data.probe.ok ? "text-ok" : "text-err")}>{data.probe.text}</span>
        ) : (
          <span className="block truncate text-[11.5px] text-muted">{t.sub}</span>
        )}
      </span>
      {(data.users ?? 0) > 1 && (
        <span title={`Used by ${data.users} sites`} className="num shrink-0 rounded-full bg-accent px-2 py-0.5 text-[11.5px] font-semibold text-white">
          ×{data.users}
        </span>
      )}
    </div>
  );
});

/* ---------------- route steps ---------------- */

export const InnerNode = memo(function InnerNode({ data }: NodeProps<TopoNode>) {
  const n = data.inner!;
  const Icon = n.kind === "tunnel" ? Laptop : n.kind === "match" ? (matchIcon[n.match_on ?? "header"] ?? stepIcon.splitter) : (stepIcon[n.kind] ?? stepIcon.splitter);
  const tone = familyTone[stepFamily(n.kind)];
  const out = forwards(n.kind);
  const caption = data.draft ? "not connected" : (data.warn ?? tone.word);
  return (
    <div
      className={cn(
        "node-card flex items-center gap-2.5 rounded-xl border bg-bg py-1.5 pr-3 pl-1.5 transition-[opacity,border-color,box-shadow,transform] duration-200 hover:-translate-y-0.5",
        data.hot ? cardHot : card,
        data.draft && !data.hot && "border-dashed shadow-none",
        data.dim && "opacity-20",
      )}
    >
      <Handle type="target" position={Position.Left} isConnectable={!data.readOnly} className="!size-2.5 !border-2 !border-bg !bg-ink-2" />
      <span className={cn("grid size-7 shrink-0 place-items-center rounded-lg", tone.tile)}>
        <Icon size={14} strokeWidth={1.8} />
      </span>
      <span className="min-w-0">
        <span className="block max-w-[170px] truncate text-[12.5px] leading-tight font-semibold">{stepLabel(n)}</span>
        <span className={cn("block max-w-[170px] truncate text-[10.5px] leading-tight tracking-wide", !data.draft && data.warn ? "text-warn" : "text-muted uppercase")}>{caption}</span>
      </span>
      {out ? <Handle type="source" position={Position.Right} isConnectable={!data.readOnly} className="!size-2.5 !border-2 !border-bg !bg-ink" /> : <Handle type="source" position={Position.Right} isConnectable={false} className={hidden} />}
    </div>
  );
});

/**
 * A detail card that lives on the map itself, beside what it describes: it pans and zooms with
 * the canvas and is dragged by its top bar. Wheel and clicks inside stay inside it.
 */
export const PopupNode = memo(function PopupNode({ data }: NodeProps<TopoNode>) {
  return (
    <div role="dialog" aria-label="Details" className="flex w-[360px] flex-col overflow-hidden rounded-2xl border border-line bg-bg shadow-[0_24px_60px_rgba(17,17,17,0.18)]" style={{ maxHeight: data.maxH ?? 580 }}>
      <div className="popup-drag relative flex h-7 shrink-0 cursor-grab items-center justify-center active:cursor-grabbing" title="Drag to move">
        <span className="h-1 w-10 rounded-full bg-line-strong" />
        {!data.bare && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              data.onClose?.();
            }}
            aria-label="Close"
            className="nodrag absolute top-1.5 right-2 grid size-7 place-items-center rounded-md text-muted transition-colors hover:bg-surface hover:text-ink"
          >
            <X size={15} />
          </button>
        )}
      </div>
      <div className={cn("nodrag nowheel nopan min-h-0 flex-1 cursor-auto", data.bare ? "flex flex-col" : "overflow-y-auto px-5 pt-1 pb-6")}>{data.content}</div>
    </div>
  );
});

/** Where every request starts: the internet. Its number is the whole edge's traffic right now. */
export const VisitorsNode = memo(function VisitorsNode({ data }: NodeProps<TopoNode>) {
  return (
    <div className={cn("flex flex-col items-center gap-2 transition-opacity duration-200", data.dim && "opacity-40")}>
      <span className="relative grid size-14 place-items-center">
        {/* still rings around it: where the many visitors come from; they never move */}
        <span aria-hidden className="absolute -inset-3 rounded-[26px] border-[1.5px] border-dashed border-[#c4c4bf] bg-bg/60" />
        <span aria-hidden className="absolute -inset-6 rounded-[34px] border-[1.5px] border-dashed border-[#d9d9d4]" />
        <span className="relative grid size-14 place-items-center rounded-2xl bg-ink text-white shadow-[0_14px_30px_-6px_rgba(17,17,17,0.35)]">
          <Users size={22} strokeWidth={1.6} />
        </span>
      </span>
      <span className="mt-3 text-center">
        <span className="figure block text-[18px]">{fmtRps(data.rps ?? 0)}</span>
        <span className="block text-[11.5px] text-muted">visitors / s</span>
      </span>
      <Handle type="source" position={Position.Right} isConnectable={false} className={hidden} style={{ top: 28 }} />
    </div>
  );
});

/* ---------------- cables ---------------- */

export function TopoCable({ id, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, data, selected }: EdgeProps<TopoEdge>) {
  const [path, lx, ly] = getBezierPath({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition });
  const alarm = (data?.err ?? 0) >= 5;
  const status = data?.status;
  // Nothing moves on a cable that leads to something down, cut off, or not connected.
  const idle = !data || data.idle || status === "down" || status === "offline";
  const hot = selected || data?.hot;
  const stroke = data?.trail
    ? "var(--accent)"
    : status === "down"
      ? "var(--err)"
      : status === "degraded"
        ? "var(--warn)"
        : status === "offline"
          ? "#c9c9c4"
          : hot
            ? "var(--accent)"
            : alarm
              ? "var(--err)"
              : idle
                ? "#d6d6d1"
                : "#bdbdb7";
  const width = data?.trail ? 4 : idle ? 1.5 : 2 + Math.min(4, Math.sqrt(data!.rps) / 4);
  const dash = status === "down" || status === "offline" ? "3 6" : data?.shadow ? "5 5" : undefined;
  const parts = data?.label?.split(" · ") ?? [];
  return (
    <g style={{ opacity: data?.dim ? 0.12 : 1, transition: "opacity 200ms" }}>
      <BaseEdge id={id} path={path} interactionWidth={20} style={{ stroke, strokeWidth: hot ? width + 1 : width, strokeDasharray: dash, strokeLinecap: "round", transition: "stroke 200ms, stroke-width 200ms" }} />
      {/* a highlight down the middle of a busy cable, so it reads as a cable, not a line */}
      {!idle && !dash && width >= 3 && <path d={path} fill="none" stroke="rgba(255,255,255,0.6)" strokeWidth={Math.max(1, width * 0.28)} className="pointer-events-none" />}
      {!idle && <Packets path={path} rps={data!.rps} tone={alarm ? "var(--err)" : "var(--accent)"} faint={data!.shadow} />}
      {parts.length > 0 && !data!.dim && (
        <EdgeLabelRenderer>
          <span
            className={cn(
              "nodrag nopan pointer-events-none absolute flex items-center gap-1 rounded-full border bg-bg px-2 py-[1px] text-[11px] shadow-[0_2px_6px_rgba(17,17,17,0.06)]",
              status === "down" || alarm ? "border-err/30 text-err" : status === "degraded" ? "border-warn/30 text-warn" : data!.whatIf ? "border-accent/30 text-accent" : hot ? "border-accent/30 text-ink" : "border-line text-ink-2",
            )}
            style={{ transform: `translate(-50%, -50%) translate(${lx}px, ${ly}px)` }}
          >
            {parts.map((p, i) => (
              <span key={i} className={cn("num", i === 0 ? "font-semibold" : "text-muted")}>
                {i > 0 && <span className="mr-1 text-faint">·</span>}
                {p}
              </span>
            ))}
          </span>
        </EdgeLabelRenderer>
      )}
    </g>
  );
}

/* ---------------- frames and notes ---------------- */

/**
 * A frame behind a group of items: a group you made (drag it by its name to move everything in
 * it) or, in the infrastructure view, the machine a set of services runs on.
 */
export const FrameNode = memo(function FrameNode({ data }: NodeProps<TopoNode>) {
  return (
    <div className={cn("size-full rounded-3xl border border-dashed", data.groupId ? "border-accent/40 bg-accent-soft/40" : "border-line-strong bg-surface/70", data.dim && "opacity-30")}>
      <span
        className={cn(
          "absolute -top-3 left-4 flex max-w-[80%] items-center gap-1.5 truncate rounded-full border bg-bg px-2.5 py-0.5 text-[12px] font-semibold shadow-[0_2px_6px_rgba(17,17,17,0.06)]",
          data.groupId ? "frame-drag cursor-grab border-accent/30 text-accent active:cursor-grabbing" : "border-line text-ink-2",
        )}
        title={data.groupId ? "Drag to move the group; right-click to rename or ungroup" : "Where these run"}
      >
        {!data.groupId && <Server size={12} strokeWidth={2} />}
        {data.label}
      </span>
    </div>
  );
});

/** A note on the map: plain text you type in place. */
export const NoteNode = memo(function NoteNode({ data }: NodeProps<TopoNode>) {
  const edit = useTopoActions((a) => a.editNote);
  return (
    <div className={cn("w-[220px] rounded-xl bg-[#fff6d6] p-1 shadow-[0_8px_20px_rgba(17,17,17,0.08)]", data.dim && "opacity-30")}>
      <div className="note-drag h-3 cursor-grab rounded-t-lg active:cursor-grabbing" title="Drag to move" />
      <textarea
        aria-label="Note"
        defaultValue={data.label}
        readOnly={data.readOnly}
        rows={Math.min(8, Math.max(2, (data.label ?? "").split("\n").length + 1))}
        onBlur={(e) => data.noteId && edit(data.noteId, e.target.value)}
        className="nodrag nowheel w-full resize-none bg-transparent px-2 pb-1.5 text-[13px] leading-snug text-ink outline-none placeholder:text-ink/40"
        placeholder="Write a note…"
      />
    </div>
  );
});

export const topoNodeTypes = { site: SiteNode, target: TargetNode, inner: InnerNode, visitors: VisitorsNode, popup: PopupNode, frame: FrameNode, note: NoteNode };
export const topoEdgeTypes = { topo: TopoCable };
