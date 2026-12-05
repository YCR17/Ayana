"use client";

import { memo } from "react";
import { create } from "zustand";
import { BaseEdge, EdgeLabelRenderer, getBezierPath, Handle, Position, type EdgeProps, type NodeProps } from "@xyflow/react";
import {
  Braces,
  Cloud,
  Database,
  Copy,
  CornerUpRight,
  EyeOff,
  Filter,
  Gauge,
  Globe,
  KeyRound,
  Laptop,
  Users,
  X,
  Link2,
  Lock,
  Network,
  Plus,
  Server,
  ShieldCheck,
  Split,
  Zap,
  type LucideIcon,
} from "lucide-react";
import { cn, fmtPct, fmtRps } from "@/lib/format";
import { forwards, SITE_W, type TopoEdge, type TopoNode } from "./model";

/** One switch for every moving particle on the Topology canvas. */
export const useTopoMotion = create<{ live: boolean; toggle: () => void }>()((set) => ({ live: true, toggle: () => set((s) => ({ live: !s.live })) }));

type Slot = "tls" | "rate_limit" | "geo_ip" | "waf" | "auth" | "cache" | "sanitizer";

/** What a node can ask the page to do; set by the page so nodes stay plain views. */
export const useTopoActions = create<{
  openCheck: (siteId: string, slot: Slot) => void;
  /** open the site's panel at its "Add a step" choices */
  openSteps: (siteId: string) => void;
}>()(() => ({ openCheck: () => {}, openSteps: () => {} }));

/** The "+" on a site card: the step choices open in the side panel, which always fits on screen. */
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
      className="nodrag grid size-7 place-items-center rounded-md text-muted transition-colors hover:bg-surface hover:text-ink"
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

// The fixed pipeline, in the order a request meets it (PROJECT §4).
const checks: { key: Slot; icon: LucideIcon; word: string }[] = [
  { key: "tls", icon: Lock, word: "HTTPS" },
  { key: "rate_limit", icon: Gauge, word: "Limit" },
  { key: "geo_ip", icon: Globe, word: "Geo" },
  { key: "waf", icon: ShieldCheck, word: "Firewall" },
  { key: "auth", icon: KeyRound, word: "Login" },
  { key: "cache", icon: Database, word: "Cache" },
  { key: "sanitizer", icon: EyeOff, word: "Clean errors" },
];

// Outline, not shadow: the cards already use box-shadow for depth.
const ring: Record<string, string> = {
  added: "outline-[3px] outline-offset-2 outline-ok outline-solid",
  changed: "outline-[3px] outline-offset-2 outline-accent outline-solid",
  removed: "outline-[3px] outline-offset-2 outline-err outline-solid",
};

export const SiteNode = memo(function SiteNode({ data }: NodeProps<TopoNode>) {
  const s = data.site!;
  const openCheck = useTopoActions((a) => a.openCheck);
  const acc = accessMeta[s.access ?? "direct"] ?? accessMeta.direct;
  const err = (s.stats?.error_pct ?? 0) >= 2;
  const enabled = (k: Slot) => (k === "tls" ? s.cert?.mode !== "none" : !!s.pipeline?.[k]?.enabled);
  return (
    <div
      className={cn(
        "node-card rounded-2xl border bg-bg px-3.5 pt-3 pb-3 transition-[opacity,box-shadow,border-color,transform] duration-200 hover:-translate-y-0.5",
        data.hot ? "border-ink shadow-[0_10px_28px_rgba(17,17,17,0.14)]" : "border-line-strong shadow-[0_1px_2px_rgba(17,17,17,0.05),0_8px_20px_rgba(17,17,17,0.06)]",
        data.pending && "border-accent",
        data.changed && ring[data.changed],
        data.dim && "opacity-20",
      )}
      style={{ width: SITE_W }}
    >
      <Handle type="target" position={Position.Left} isConnectable={false} className={hidden} />
      <div className="flex items-center gap-2.5">
        <span className={cn("grid size-8 shrink-0 place-items-center rounded-lg text-white", err ? "bg-err" : "bg-ink")}>
          <acc.icon size={15} strokeWidth={1.7} />
        </span>
        <span className="min-w-0 flex-1">
          <span className={cn("block truncate text-[14px] font-medium", err && "text-err")}>{s.host}</span>
          <span className="block text-[11.5px] text-muted">
            {acc.word}
            {s.routes.edges.length === 0 ? " · no route yet" : ""}
            {data.pending ? " · edited" : ""}
          </span>
        </span>
        {!data.readOnly && <AddStep siteId={s.id} />}
      </div>
      <div className="mt-2.5 flex items-center justify-between gap-2">
        <span className="nodrag flex gap-1" role="group" aria-label="Checks">
          {checks.map((c) => (
            <button
              key={c.key}
              type="button"
              title={`${c.word} ${enabled(c.key) ? "on" : "off"} · click to change`}
              aria-label={`${c.word} ${enabled(c.key) ? "on" : "off"}`}
              onClick={(e) => {
                e.stopPropagation();
                openCheck(s.id, c.key);
              }}
              className={cn(
                "grid size-[22px] place-items-center rounded-md transition-[transform,background-color] duration-150 hover:-translate-y-px",
                enabled(c.key) ? "bg-ink text-white hover:bg-accent" : "bg-surface-2 text-faint hover:bg-line-strong hover:text-ink",
              )}
            >
              <c.icon size={12} strokeWidth={2} />
            </button>
          ))}
        </span>
        <span className="flex items-baseline gap-2 text-[12px] text-muted">
          <span className="num text-[13px] font-medium text-ink">{fmtRps(s.stats?.rps ?? 0)}</span>/s
          <span className={cn("num", err && "font-medium text-err")}>{fmtPct(s.stats?.error_pct ?? 0)}</span>
        </span>
      </div>
      <Handle type="source" position={Position.Right} isConnectable={!data.readOnly} className="!size-3 !border-2 !border-bg !bg-ink" />
    </div>
  );
});

const targetIcon: Record<string, LucideIcon> = { service: Server, address: Link2, tunnel: Laptop, mock: Braces, redirect: CornerUpRight };

export const TargetNode = memo(function TargetNode({ data }: NodeProps<TopoNode>) {
  const t = data.target!;
  const Icon = targetIcon[t.kind];
  const down = t.health === "down";
  const shaky = t.health === "degraded";
  return (
    <div
      className={cn(
        "node-card flex w-[236px] items-center gap-3 rounded-full border bg-bg py-1.5 pr-4 pl-1.5 transition-[opacity,box-shadow,border-color,transform] duration-200 hover:-translate-y-0.5",
        data.hot ? "border-ink shadow-[0_10px_28px_rgba(17,17,17,0.14)]" : "border-line-strong shadow-[0_1px_2px_rgba(17,17,17,0.05),0_8px_20px_rgba(17,17,17,0.06)]",
        down && "border-err",
        shaky && "border-warn",
        data.changed && ring[data.changed],
        data.dim && "opacity-20",
      )}
    >
      <Handle type="target" position={Position.Left} isConnectable={!data.readOnly} className="!size-3 !border-2 !border-bg !bg-ink" />
      <span className={cn("grid size-9 shrink-0 place-items-center rounded-full", t.kind === "service" ? "bg-ink text-white" : "bg-surface text-ink-2", down && "bg-err text-white", shaky && "bg-warn text-white")}>
        <Icon size={16} strokeWidth={1.6} />
      </span>
      <span className="min-w-0 flex-1">
        <span className={cn("block truncate text-[13.5px] font-medium", down && "text-err", shaky && "text-warn")}>{t.label}</span>
        <span className="block truncate text-[11.5px] text-muted">{t.sub}</span>
      </span>
      {(data.users ?? 0) > 1 && (
        <span title={`Used by ${data.users} sites`} className="num shrink-0 rounded-full bg-accent px-2 py-0.5 text-[11.5px] font-medium text-white">
          ×{data.users}
        </span>
      )}
    </div>
  );
});

const innerMeta: Record<string, { icon: LucideIcon; word: (n: NonNullable<TopoNode["data"]["inner"]>) => string }> = {
  splitter: { icon: Split, word: () => "Split" },
  match: { icon: Filter, word: (n) => `If ${n.header ?? "header"}: ${n.value ?? ""}` },
  mirror: { icon: Copy, word: (n) => `Copy ${n.sample_rate_pct ?? 0}%` },
  chaos: { icon: Zap, word: (n) => `Fault ${n.latency_ms ? `+${n.latency_ms} ms` : ""}`.trim() },
  // Ends, shown like this only while they are loose steps.
  mock: { icon: Braces, word: (n) => `Fixed ${n.mock_status ?? 200}` },
  redirect: { icon: CornerUpRight, word: (n) => `Redirect ${n.redirect_code ?? 301}` },
  tunnel: { icon: Laptop, word: (n) => `Local tunnel · ${(n.tunnel_id ?? "").replace(/^tun_/, "")}` },
};

export const InnerNode = memo(function InnerNode({ data }: NodeProps<TopoNode>) {
  const n = data.inner!;
  const m = innerMeta[n.kind] ?? { icon: Split, word: () => n.kind };
  const out = forwards(n.kind);
  return (
    <div
      className={cn(
        "node-card flex items-center gap-2 rounded-full border bg-bg py-1 pr-3 pl-1 text-[12.5px] transition-[opacity,border-color,box-shadow,transform] duration-200 hover:-translate-y-0.5",
        data.hot ? "border-ink shadow-[0_8px_20px_rgba(17,17,17,0.14)]" : "border-line-strong",
        data.draft && !data.hot && "border-dashed",
        data.dim && "opacity-20",
      )}
    >
      <Handle type="target" position={Position.Left} isConnectable={!data.readOnly} className="!size-2.5 !border-2 !border-bg !bg-ink-2" />
      <span className={cn("grid size-6 place-items-center rounded-full", data.hot ? "bg-ink text-white" : "bg-surface text-ink-2")}>
        <m.icon size={13} strokeWidth={1.7} />
      </span>
      <span className="min-w-0">
        <span className="block max-w-[150px] truncate font-medium">{m.word(n)}</span>
        {data.draft && <span className="block text-[11px] leading-tight text-muted">not connected</span>}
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

/** Where every request starts. Its number is the whole edge's traffic right now. */
export const VisitorsNode = memo(function VisitorsNode({ data }: NodeProps<TopoNode>) {
  return (
    <div className={cn("flex flex-col items-center gap-2 transition-opacity duration-200", data.dim && "opacity-40")}>
      <span className="grid size-14 place-items-center rounded-2xl bg-ink text-white shadow-[0_10px_28px_rgba(17,17,17,0.18)]">
        <Users size={22} strokeWidth={1.6} />
      </span>
      <span className="text-center">
        <span className="figure block text-[18px]">{fmtRps(data.rps ?? 0)}</span>
        <span className="block text-[11.5px] text-muted">visitors / s</span>
      </span>
      <Handle type="source" position={Position.Right} isConnectable={false} className={hidden} style={{ top: 28 }} />
    </div>
  );
});

/** Seconds for one particle step: busier cables run faster. */
const flowSeconds = (rps: number) => Math.min(2.2, Math.max(0.45, 2.2 - 0.55 * Math.log10(rps + 1)));

export function TopoCable({ id, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, data, selected }: EdgeProps<TopoEdge>) {
  const live = useTopoMotion((s) => s.live);
  const [path, lx, ly] = getBezierPath({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition });
  const alarm = (data?.err ?? 0) >= 5;
  const idle = !data || data.idle;
  const hot = selected || data?.hot;
  const stroke = hot ? "var(--accent)" : alarm ? "var(--err)" : idle ? "#dcdcd8" : "#b5b5b0";
  const width = idle ? 1.5 : 1.5 + Math.min(4, Math.sqrt(data!.rps) / 5);
  return (
    <g style={{ opacity: data?.dim ? 0.12 : 1, transition: "opacity 200ms" }}>
      <BaseEdge id={id} path={path} interactionWidth={18} style={{ stroke, strokeWidth: hot ? width + 1 : width, strokeDasharray: data?.shadow ? "4 5" : undefined }} />
      {!idle && (
        <path
          d={path}
          fill="none"
          stroke={alarm ? "var(--err)" : "var(--accent)"}
          strokeOpacity={data!.shadow ? 0.45 : 1}
          strokeWidth={3}
          strokeLinecap="round"
          strokeDasharray="5 19"
          className={cn("edge-flow pointer-events-none", !live && "edge-flow--paused")}
          style={{ animationDuration: `${flowSeconds(data!.rps).toFixed(2)}s` }}
        />
      )}
      {data?.label && !data.dim && (
        <EdgeLabelRenderer>
          <span
            className={cn("nodrag nopan pointer-events-none absolute rounded-full bg-bg px-1.5 text-[11.5px] font-medium", alarm ? "text-err" : "text-ink-2")}
            style={{ transform: `translate(-50%, -50%) translate(${lx}px, ${ly}px)` }}
          >
            {data.label}
          </span>
        </EdgeLabelRenderer>
      )}
    </g>
  );
}

export const topoNodeTypes = { site: SiteNode, target: TargetNode, inner: InnerNode, visitors: VisitorsNode, popup: PopupNode };
export const topoEdgeTypes = { topo: TopoCable };
