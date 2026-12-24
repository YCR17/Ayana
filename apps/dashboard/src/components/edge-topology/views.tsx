"use client";

import { memo, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { create } from "zustand";
import { BaseEdge, EdgeLabelRenderer, getBezierPath, Handle, NodeResizer, Position, useUpdateNodeInternals, type EdgeProps, type NodeProps } from "@xyflow/react";
import {
  ArrowLeftRight,
  ArrowRight,
  Asterisk,
  Ban,
  Blocks,
  Braces,
  Cable,
  ChevronDown,
  ChevronUp,
  Clock,
  Cloud,
  Construction,
  CornerUpRight,
  Database,
  EyeOff,
  FileCode,
  Filter,
  Flag,
  FolderClosed,
  Gauge,
  Globe,
  GripVertical,
  Heading,
  Hourglass,
  KeyRound,
  Laptop,
  Link2,
  Lock,
  Minimize2,
  Network,
  Plus,
  Power,
  Replace,
  Route,
  Ruler,
  Search,
  Server,
  ShieldCheck,
  SquareDashed,
  Users,
  X,
  Zap,
  type LucideIcon,
} from "lucide-react";
import type { ApiNode, ApiRule, ApiStepState } from "@/lib/api-types";
import { cn, fmtMs, fmtPct, fmtRps } from "@/lib/format";
import { ANY_HOST, siteName } from "@/lib/site-address";
import { forwards, httpsOn, ruleName, SITE_W, stepChoices, stepFamily, stepLabel, type Part, type StepChoice, type TopoEdge, type TopoNode, type WayHandle } from "./model";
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

/** What can be done to a group block. */
export type BlockOp =
  | { toggle: true }
  | { rename: string }
  | { remove: true }
  | { resizeStart: true }
  | { resize: { x: number; y: number; width: number; height: number } }
  | { addPort: "in" | "out" }
  | { removePort: { dir: "in" | "out"; id: string } }
  | { renamePort: { dir: "in" | "out"; id: string; name: string } };

/** What a node can ask the page to do; set by the page so nodes stay plain views. */
export const useTopoActions = create<{
  /** open the site's panel at its "Add a step" choices */
  openSteps: (siteId: string) => void;
  /** a note's text changed (on blur) */
  editNote: (id: string, text: string) => void;
  /**
   * a step switched on (""), or off: passing requests on, or stopping them; a split or a
   * balancer passing sends everything down `passTo` (a cable id)
   */
  switchStep: (siteId: string, nodeId: string, state: ApiStepState, passTo?: string) => void;
  /** a switch step pointed at another of its cables */
  pickExit: (siteId: string, nodeId: string, edgeId: string) => void;
  /**
   * open a step's details; `owner` is where it lives ("site:ID", or "draft:ID" for a loose
   * step), `at` the box on the map to show them beside
   */
  openStep: (owner: string, nodeId: string, at: string) => void;
  /** a step dropped into a condition's rule (from a site's routes, a loose step, another rule) */
  moveInside: (fromOwner: string, stepId: string, toOwner: string, condId: string, ruleId: string, index?: number) => void;
  /** a new step made straight inside a rule */
  addInside: (owner: string, condId: string, ruleId: string, choice: StepChoice) => void;
  /** a condition's rules: add one, take one out, move one, switch one on or off */
  editRule: (owner: string, condId: string, op: { add: true } | { remove: string } | { move: string; to: number } | { toggle: string }) => void;
  /** a group block: fold or open it, name it, pull it bigger, or take it away (its steps stay) */
  editBlock: (id: string, op: BlockOp) => void;
  /** a group frame: give it another name */
  editGroup: (id: string, op: { rename: string }) => void;
}>()(() => ({ openSteps: () => {}, editNote: () => {}, switchStep: () => {}, pickExit: () => {}, openStep: () => {}, moveInside: () => {}, addInside: () => {}, editRule: () => {}, editBlock: () => {}, editGroup: () => {} }));

/** What a rule can check, for its "+ check" menu. */
const checkChoices: { choice: StepChoice; icon: LucideIcon; word: string }[] = [
  { choice: "match_path", icon: Route, word: "Path" },
  { choice: "match", icon: Filter, word: "Header" },
  { choice: "match_method", icon: ArrowLeftRight, word: "Method" },
  { choice: "match_query", icon: Search, word: "Query" },
  { choice: "match_ip", icon: Network, word: "Address" },
  { choice: "match_country", icon: Flag, word: "Country" },
  { choice: "match_origin", icon: Cable, word: "Where from" },
  { choice: "match_schedule", icon: Clock, word: "Time" },
];

/** What a rule can do before its request leaves, for its "+ step" menu. */
const doChoices: { choice: StepChoice; icon: LucideIcon; word: string }[] = [
  { choice: "headers", icon: Heading, word: "Headers" },
  { choice: "rewrite", icon: Replace, word: "Rewrite path" },
  { choice: "body_rewrite", icon: FileCode, word: "Rewrite body" },
  { choice: "limit", icon: Gauge, word: "Rate limit" },
  { choice: "login", icon: KeyRound, word: "Login" },
  { choice: "firewall", icon: ShieldCheck, word: "Firewall" },
  { choice: "geo", icon: Globe, word: "Countries" },
  { choice: "cache", icon: Database, word: "Cache" },
  { choice: "clean", icon: EyeOff, word: "Clean errors" },
  { choice: "body_limit", icon: Ruler, word: "Size limit" },
  { choice: "allow", icon: Network, word: "Only addresses" },
  { choice: "query", icon: Search, word: "Query" },
  { choice: "cors", icon: Link2, word: "CORS" },
  { choice: "secure_headers", icon: Lock, word: "Secure headers" },
  { choice: "compress", icon: Minimize2, word: "Compress" },
  { choice: "waitroom", icon: Hourglass, word: "Waiting room" },
  { choice: "maintenance", icon: Construction, word: "Maintenance" },
  { choice: "chaos", icon: Zap, word: "Fault" },
];

/** Where a dragged step would land inside a rule, so only that one place shows a line. */
const useDropAt = create<{ at: { key: string; index: number } | null; set: (at: { key: string; index: number } | null) => void }>()((set) => ({ at: null, set: (at) => set({ at }) }));

/** The drag-and-drop type of a step block being moved (where it lives and its id). */
export const STEP_MIME = "application/x-ayana-step";
/** Also set while dragging: which part of a rule the step goes in, readable during the drag. */
const partMime = (p: Part) => `application/x-ayana-part-${p}`;
/** A rule being dragged to another place in its condition. */
const RULE_MIME = "application/x-ayana-rule";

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

/** Where cables meet a site card: the middle of its header. */
export const SITE_CABLE_Y = 28; // 12 padding + half the 32 px header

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
  // "Other sites" has no address and no one way in: it says what it takes instead.
  const rest = s.host === ANY_HOST;
  const acc = rest ? { icon: Asterisk, word: "Hosts not on the list" } : (accessMeta[s.access ?? "direct"] ?? accessMeta.direct);
  const err = (s.stats?.error_pct ?? 0) >= 2;
  const stopped = ["rate_limit", "geo_ip", "waf", "auth", "loop", "off"].reduce((a, k) => a + (s.stats?.checks?.[k] ?? 0), 0);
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
          <span className={cn("block truncate text-[14px] leading-tight font-semibold", err && "text-err")}>{siteName(s.host)}</span>
          <span className="flex items-center gap-1 truncate text-[11.5px] text-muted">
            {acc.word}
            {httpsOn(s) && (
              <>
                <span className="text-faint">·</span>
                <Lock size={10.5} strokeWidth={2.2} aria-label="HTTPS" />
              </>
            )}
            {s.routes.edges.length === 0 ? " · no route yet" : ""}
            {data.pending ? " · edited" : ""}
          </span>
        </span>
        {!data.readOnly && <AddStep siteId={s.id} />}
      </div>
      <div className="mt-2 flex h-5 items-center gap-2.5 text-[11.5px] text-muted">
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

const targetIcon: Record<string, LucideIcon> = { service: Server, address: Link2, tunnel: Laptop, mock: Braces, redirect: CornerUpRight, static: FolderClosed };
const healthLed: Record<string, string> = { healthy: "bg-ok", down: "bg-err", degraded: "bg-warn", unknown: "bg-faint" };
const healthWord: Record<string, string> = { healthy: "up", down: "down", degraded: "breaker open", unknown: "not checked" };

export const TargetNode = memo(function TargetNode({ data }: NodeProps<TopoNode>) {
  const t = data.target!;
  const Icon = targetIcon[t.kind];
  const down = t.health === "down" || !!data.whatIf;
  const shaky = t.health === "degraded";
  const own = t.kind === "mock" || t.kind === "redirect" || t.kind === "static";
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

/**
 * A small menu that opens under the thing that opened it, drawn above the whole map (so the
 * next step on the map never covers it). It stays open while the pointer moves to it; a
 * click anywhere else, or Escape, closes it.
 */
function FloatMenu({ anchor, width, align = "right", onClose, children }: { anchor: HTMLElement | null; width: number; align?: "left" | "right"; onClose: () => void; children: React.ReactNode }) {
  const menu = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  useEffect(() => {
    close.current = onClose;
  });
  useEffect(() => {
    const away = (e: PointerEvent) => !menu.current?.contains(e.target as Node) && !anchor?.contains(e.target as Node) && close.current();
    const esc = (e: KeyboardEvent) => e.key === "Escape" && close.current();
    const gone = () => close.current(); // the map moved under it
    window.addEventListener("pointerdown", away, true);
    window.addEventListener("keydown", esc);
    window.addEventListener("wheel", gone, { passive: true });
    return () => {
      window.removeEventListener("pointerdown", away, true);
      window.removeEventListener("keydown", esc);
      window.removeEventListener("wheel", gone);
    };
  }, [anchor]);
  if (!anchor) return null;
  const r = anchor.getBoundingClientRect();
  const left = Math.max(8, Math.min(window.innerWidth - width - 8, align === "right" ? r.right - width : r.left));
  return createPortal(
    <div ref={menu} role="menu" className="fixed z-[60] rounded-xl border border-line bg-bg p-1 shadow-[0_12px_30px_rgba(17,17,17,0.14)]" style={{ top: r.bottom + 6, left, width }}>
      {children}
    </div>,
    document.body,
  );
}

/** How a step can be off, for its switch: the ways (pass, block), and for a split or a balancer the cables it can send everything down. */
type OffChoice = { ways: ApiStepState[]; cables?: { id: string; label: string }[]; word?: string };

/**
 * A step's switch. On, it is a filled pill; off, a hollow one, red-edged when it stops traffic.
 * Switching off asks how, when there is a choice: let requests through as if the step weren't
 * there (for a split or a balancer: all of them down which cable), or stop them. A step with
 * one way to be off (a copy straight off the router, a maintenance page, an end) just goes off.
 */
function StepSwitch({ state, off, onSet, readOnly }: { state: ApiStepState; off: OffChoice; onSet: (s: ApiStepState, passTo?: string) => void; readOnly?: boolean }) {
  const [ask, setAsk] = useState(false);
  const [box, setBox] = useState<HTMLSpanElement | null>(null);
  const on = !state;
  const word = on ? "On" : (off.word ?? (state === "pass" ? "Off · lets traffic through" : "Off · stops traffic"));
  const choices = [
    ...(off.ways.includes("pass")
      ? off.cables?.length
        ? off.cables.map((c) => ({ s: "pass" as const, to: c.id, icon: ArrowRight, word: `All to ${c.label}`, hint: "Every request takes this cable" }))
        : [{ s: "pass" as const, to: undefined, icon: ArrowRight, word: off.ways.length === 1 ? "Switch off" : "Let traffic through", hint: off.ways.length === 1 ? (off.word ?? "") : "As if this step weren't there" }]
      : []),
    ...(off.ways.includes("block") ? [{ s: "block" as const, to: undefined, icon: Ban, word: "Stop traffic", hint: "Requests here get 503" }] : []),
  ];
  return (
    <span ref={setBox} className="nodrag nopan nowheel relative shrink-0">
      <button
        type="button"
        role="switch"
        aria-checked={on}
        aria-label={`${word}. ${on ? "Switch off" : "Switch on"}`}
        title={word}
        disabled={readOnly}
        onClick={(e) => {
          e.stopPropagation();
          if (!on) return onSet("");
          if (choices.length === 1) return onSet(choices[0].s, choices[0].to);
          setAsk((a) => !a);
        }}
        className={cn(
          "relative block h-[16px] w-[28px] rounded-full border transition-colors duration-150 disabled:cursor-default",
          on ? "border-ink bg-ink" : state === "block" ? "border-err bg-err-soft" : "border-line-strong bg-surface",
        )}
      >
        <span
          className={cn(
            "absolute top-1/2 size-[10px] -translate-y-1/2 rounded-full transition-[left,background-color] duration-150",
            on ? "left-[14px] bg-white" : state === "block" ? "left-[2px] bg-err" : "left-[2px] bg-faint",
          )}
        />
      </button>
      {ask && (
        <FloatMenu anchor={box} width={224} onClose={() => setAsk(false)}>
          {choices.map((o) => (
            <button
              key={o.s + (o.to ?? "")}
              type="button"
              role="menuitem"
              onClick={(e) => {
                e.stopPropagation();
                setAsk(false);
                onSet(o.s, o.to);
              }}
              className="flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-surface"
            >
              <o.icon size={14} className={cn("mt-px shrink-0", o.s === "block" ? "text-err" : "text-ink-2")} />
              <span>
                <span className="block text-[12.5px] font-semibold">{o.word}</span>
                <span className="block text-[11.5px] text-muted">{o.hint}</span>
              </span>
            </button>
          ))}
        </FloatMenu>
      )}
    </span>
  );
}

const wayWords: Record<"copy" | "match" | "ban", [string, string, WayHandle, WayHandle]> = {
  copy: ["on", "copy", "on", "copy"],
  match: ["yes", "else", "yes", "else"],
  ban: ["on", "caught", "on", "caught"],
};

/* ---------------- a condition: steps inside a step ---------------- */

/** A step's icon: what a match or a condition compares, or the kind of step. */
function StepGlyph({ node, size }: { node: ApiNode; size: number }) {
  const Icon = node.kind === "tunnel" ? Laptop : node.kind === "condition" ? Blocks : node.kind === "match" ? (matchIcon[node.match_on ?? "header"] ?? stepIcon.splitter) : (stepIcon[node.kind] ?? stepIcon.splitter);
  return <Icon size={size} strokeWidth={1.8} />;
}

/** Dragging a step block: where it lives, its id, and which part of a rule it goes in. */
function dragStep(e: React.DragEvent, owner: string, node: ApiNode) {
  e.stopPropagation();
  e.dataTransfer.setData(STEP_MIME, JSON.stringify({ owner, id: node.id }));
  e.dataTransfer.setData(partMime(node.kind === "match" ? "match" : "steps"), "1");
  e.dataTransfer.effectAllowed = "move";
}

/**
 * A step a rule does, like a block in Scratch: a solid piece with a tab below it, so the steps
 * stack in the order they run. Drag it to another place, another rule, or out onto the map;
 * click it for its details.
 */
/**
 * A step inside a condition's rule, drawn exactly as a step is on the map: its card, its
 * colour, its name and what it is for, and its switch. Drag it to another place, another
 * rule, or out onto the map; click it for its details.
 */
function Block({ owner, node, anchor, readOnly, onOver, check }: { owner: string; node: ApiNode; anchor: string; readOnly?: boolean; onOver: (e: React.DragEvent) => void; check?: boolean }) {
  const open = useTopoActions((a) => a.openStep);
  const sw = useTopoActions((a) => a.switchStep);
  const tone = familyTone[stepFamily(node.kind)];
  const state = (node.state ?? "") as ApiStepState;
  const caption = state ? (check ? "off · left out of the rule" : state === "pass" ? "off · lets traffic through" : "off · stops traffic") : check ? "checks" : tone.word;
  return (
    <div
      draggable={!readOnly}
      onDragStart={(e) => dragStep(e, owner, node)}
      onDragEnd={() => useDropAt.getState().set(null)}
      onDragOver={onOver}
      onClick={(e) => {
        e.stopPropagation();
        open(owner, node.id, anchor);
      }}
      title={readOnly ? stepLabel(node) : `${stepLabel(node)} · drag to move, click for details`}
      className={cn(
        "flex cursor-grab items-center gap-2.5 rounded-xl border bg-bg py-1.5 pr-2 pl-1.5 transition-[border-color,box-shadow,transform] duration-200 hover:-translate-y-0.5 active:cursor-grabbing",
        card,
        state === "pass" && "border-dashed",
        state === "block" && "border-err/50",
      )}
    >
      <span className={cn("grid size-7 shrink-0 place-items-center rounded-lg", tone.tile, state && "opacity-45")}>
        <StepGlyph node={node} size={14} />
      </span>
      <span className={cn("min-w-0 flex-1", state === "pass" && "opacity-60")}>
        <span className={cn("block truncate text-[12.5px] leading-tight font-semibold", state === "pass" && "line-through decoration-faint")}>{stepLabel(node)}</span>
        <span className={cn("block truncate text-[10.5px] leading-tight tracking-wide uppercase", state === "block" ? "text-err" : "text-muted")}>{caption}</span>
      </span>
      {owner.startsWith("site:") && <StepSwitch state={state} off={{ ways: check ? ["pass"] : ["pass", "block"], word: check ? "Off · left out of the rule" : undefined }} readOnly={readOnly} onSet={(s) => sw(owner.slice(5), node.id, s)} />}
    </div>
  );
}

/** Something a rule checks: a match step, drawn as one. Off, it is left out of the rule. */
function Check(props: { owner: string; node: ApiNode; anchor: string; readOnly?: boolean; onOver: (e: React.DragEvent) => void }) {
  return <Block {...props} check />;
}

/** "+ check" or "+ step": a new one made straight inside a rule. */
function AddInRule({ owner, cond, rule, part }: { owner: string; cond: string; rule: string; part: Part }) {
  const [open, setOpen] = useState(false);
  const [box, setBox] = useState<HTMLButtonElement | null>(null);
  const add = useTopoActions((a) => a.addInside);
  const list = part === "match" ? checkChoices : doChoices;
  return (
    <>
      <button
        ref={setBox}
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          setOpen((o) => !o);
        }}
        className="flex h-6 items-center gap-1 rounded-md px-1.5 text-[11px] font-medium text-muted transition-colors hover:bg-surface hover:text-ink"
      >
        <Plus size={11} /> {part === "match" ? "check" : "step"}
      </button>
      {open && (
        <FloatMenu anchor={box} width={232} align="left" onClose={() => setOpen(false)}>
          <div className="grid grid-cols-2 gap-0.5">
            {list.map((c) => (
              <button
                key={c.choice}
                type="button"
                role="menuitem"
                onClick={(e) => {
                  e.stopPropagation();
                  setOpen(false);
                  add(owner, cond, rule, c.choice);
                }}
                className="flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-left text-[11.5px] font-medium hover:bg-surface"
              >
                <span className={cn("grid size-5 place-items-center rounded", familyTone[stepFamily(stepChoices[c.choice].kind)].tile)}>
                  <c.icon size={11} />
                </span>
                {c.word}
              </button>
            ))}
          </div>
        </FloatMenu>
      )}
    </>
  );
}

/**
 * One rule of a condition, a row: what it checks (match steps; all must match), then what it does
 * (blocks, in order), and on the right its own cable dot. Steps dropped on the row land in the
 * part their kind belongs to, where the line shows. The grip on the left moves the row.
 */
function RuleRow({ owner, cond, rule, index, anchor, readOnly, connectable }: { owner: string; cond: ApiNode; rule: ApiRule; index: number; anchor: string; readOnly?: boolean; connectable: boolean }) {
  const setAt = useDropAt((s) => s.set);
  const at = useDropAt((s) => (s.at?.key.startsWith(`${cond.id}|${rule.id}|`) ? s.at : null));
  const move = useTopoActions((a) => a.moveInside);
  const edit = useTopoActions((a) => a.editRule);
  const [rowOver, setRowOver] = useState<"above" | "below" | null>(null);
  const partOf = (e: React.DragEvent): Part | null => (e.dataTransfer.types.includes(partMime("match")) ? "match" : e.dataTransfer.types.includes(partMime("steps")) ? "steps" : null);
  const lineAt = (part: Part, i: number) => at?.key === `${cond.id}|${rule.id}|${part}` && at.index === i;
  const over = (part: Part, i: number) => (e: React.DragEvent) => {
    if (readOnly || partOf(e) !== part) return;
    e.preventDefault();
    e.stopPropagation();
    const r = e.currentTarget.getBoundingClientRect();
    const before = e.clientY < r.top + r.height / 2;
    setAt({ key: `${cond.id}|${rule.id}|${part}`, index: before ? i : i + 1 });
  };
  const off = rule.state === "pass";
  return (
    <div
      className={cn("relative border-t border-line", rowOver === "above" && "border-t-2 border-t-accent", rowOver === "below" && "border-b-2 border-b-accent")}
      onDragOver={(e) => {
        if (readOnly || !e.dataTransfer.types.includes(RULE_MIME)) return;
        e.preventDefault();
        e.stopPropagation();
        const r = e.currentTarget.getBoundingClientRect();
        setRowOver(e.clientY < r.top + r.height / 2 ? "above" : "below");
      }}
      onDragLeave={(e) => !e.currentTarget.contains(e.relatedTarget as Node) && setRowOver(null)}
      onDrop={(e) => {
        const raw = e.dataTransfer.getData(RULE_MIME);
        const where = rowOver;
        setRowOver(null);
        if (!raw) return;
        e.preventDefault();
        e.stopPropagation();
        const p = JSON.parse(raw) as { cond: string; rule: string };
        if (p.cond === cond.id) edit(owner, cond.id, { move: p.rule, to: where === "below" ? index + 1 : index });
      }}
    >
      <div
        data-cond-drop={`${owner}|${cond.id}|${rule.id}`}
        className={cn("nodrag nopan nowheel flex gap-1.5 py-2 pr-7 pl-1.5", at && "bg-accent-soft/50", off && "opacity-50")}
        onDragOver={(e) => {
          const part = partOf(e);
          if (readOnly || !part) return;
          e.preventDefault();
          e.stopPropagation();
          e.dataTransfer.dropEffect = "move";
          if (!at || e.target === e.currentTarget) setAt({ key: `${cond.id}|${rule.id}|${part}`, index: (part === "match" ? rule.match : rule.steps).length });
        }}
        onDragLeave={(e) => !e.currentTarget.contains(e.relatedTarget as Node) && setAt(null)}
        onDrop={(e) => {
          const raw = e.dataTransfer.getData(STEP_MIME);
          const index = at?.index;
          setAt(null);
          if (!raw) return;
          e.preventDefault();
          e.stopPropagation();
          const p = JSON.parse(raw) as { owner: string; id: string };
          move(p.owner, p.id, owner, cond.id, rule.id, index);
        }}
      >
        {/* the grip: drag the rule up or down (rules are tried top to bottom) */}
        <span
          draggable={!readOnly}
          onDragStart={(e) => {
            e.stopPropagation();
            e.dataTransfer.setData(RULE_MIME, JSON.stringify({ cond: cond.id, rule: rule.id }));
            e.dataTransfer.effectAllowed = "move";
          }}
          title={readOnly ? undefined : "Drag to move this rule"}
          className={cn("mt-0.5 grid w-4 shrink-0 cursor-grab place-items-start text-faint active:cursor-grabbing", readOnly && "cursor-default")}
        >
          <GripVertical size={13} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="text-[10.5px] font-bold tracking-wide text-muted uppercase">{index === 0 ? "if" : "else if"}</span>
            <span className="truncate text-[11px] font-semibold text-ink-2">{ruleName(cond, rule)}</span>
            {off && <span className="text-[10px] text-muted uppercase">off</span>}
            <span className="flex-1" />
            {!readOnly && (
              <>
                <button type="button" title={off ? "Switch this rule on" : "Switch this rule off: it is skipped"} onClick={(e) => (e.stopPropagation(), edit(owner, cond.id, { toggle: rule.id }))} className="grid size-5 place-items-center rounded text-faint hover:bg-surface hover:text-ink">
                  <Power size={11} />
                </button>
                <button type="button" title="Remove this rule" onClick={(e) => (e.stopPropagation(), edit(owner, cond.id, { remove: rule.id }))} className="grid size-5 place-items-center rounded text-faint hover:bg-err-soft hover:text-err">
                  <X size={11} />
                </button>
              </>
            )}
          </div>
          {/* what it checks: all must match */}
          <div className="mt-1.5 flex flex-col gap-1">
            {rule.match.map((m, i) => (
              <div key={m.id}>
                {lineAt("match", i) && <span aria-hidden className="my-0.5 block h-[3px] rounded-full bg-accent" />}
                {i > 0 && <span className="block pb-1 pl-2 text-[10px] font-semibold tracking-wide text-muted uppercase">and</span>}
                <Check owner={owner} node={m} anchor={anchor} readOnly={readOnly} onOver={over("match", i)} />
              </div>
            ))}
            {lineAt("match", rule.match.length) && <span aria-hidden className="my-0.5 block h-[3px] rounded-full bg-accent" />}
            <div className="flex items-center gap-1">
              {!rule.match.length && <span className="rounded-full border border-dashed border-line-strong px-2 py-[2px] text-[10.5px] text-faint">every request</span>}
              {!readOnly && <AddInRule owner={owner} cond={cond.id} rule={rule.id} part="match" />}
            </div>
          </div>
          {rule.steps.length > 0 && <span className="mt-2 block pl-2 text-[10px] font-semibold tracking-wide text-muted uppercase">then</span>}
          {/* what it does, in order, before it leaves */}
          <div className="mt-1.5 flex flex-col gap-[5px]">
            {rule.steps.map((s, i) => (
              <div key={s.id}>
                {lineAt("steps", i) && <span aria-hidden className="my-0.5 block h-[3px] rounded-full bg-accent" />}
                <Block owner={owner} node={s} anchor={anchor} readOnly={readOnly} onOver={over("steps", i)} />
              </div>
            ))}
            {lineAt("steps", rule.steps.length) && <span aria-hidden className="my-0.5 block h-[3px] rounded-full bg-accent" />}
            {!readOnly && (
              <div>
                <AddInRule owner={owner} cond={cond.id} rule={rule.id} part="steps" />
              </div>
            )}
          </div>
        </div>
      </div>
      {/* this rule's own cable */}
      <Handle id={rule.id} type="source" position={Position.Right} isConnectable={connectable} title={`${ruleName(cond, rule)}: where its requests go`} className="!size-3 !border-2 !border-bg !bg-accent" style={{ top: 20 }} />
    </div>
  );
}

/**
 * A condition: rules in rows, tried top to bottom, each with its own cable on the right; a
 * request takes the first rule that fits, runs that rule's steps and leaves down its cable.
 * The last row, "otherwise", has the cable for every request no rule takes.
 */
function ConditionNode({ data }: { data: TopoNode["data"] }) {
  const n = data.inner!;
  const state = (n.state ?? "") as ApiStepState;
  const switchStep = useTopoActions((a) => a.switchStep);
  const edit = useTopoActions((a) => a.editRule);
  const owner = data.siteId ? `site:${data.siteId}` : `draft:${n.id}`;
  const anchor = data.siteId ? `in:${data.siteId}:${n.id}` : `draft:${n.id}`;
  const caption = data.draft ? "loose: cable a site to it" : state ? (data.off?.word ?? "off") : (data.warn ?? (data.front ? "every request" : null));
  const connectable = !data.readOnly && !data.draft;
  return (
    <div
      className={cn(
        "node-card w-[288px] rounded-xl border bg-bg transition-[opacity,border-color,box-shadow] duration-200",
        data.hot ? cardHot : card,
        data.draft && !data.hot && "border-dashed",
        state === "pass" && !data.hot && "border-dashed",
        state === "block" && !data.hot && "border-err/50",
        data.dim && "opacity-20",
      )}
    >
      <Handle type="target" position={Position.Left} isConnectable={!data.readOnly} className="!size-2.5 !border-2 !border-bg !bg-ink-2" style={{ top: 22 }} />
      <div className="flex items-center gap-2.5 py-1.5 pr-2.5 pl-1.5">
        <span className={cn("grid size-7 shrink-0 place-items-center rounded-lg bg-accent text-white", state && "opacity-45")}>
          <Blocks size={14} strokeWidth={1.8} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[12.5px] leading-tight font-semibold">{stepLabel(n)}</span>
          <span className={cn("block truncate text-[10.5px] leading-tight tracking-wide", state === "block" ? "text-err" : !state && data.warn ? "text-warn" : "text-muted uppercase")}>{caption ?? "first rule that fits"}</span>
        </span>
        {!data.draft && data.siteId && (
          <StepSwitch state={state} off={data.off ?? { ways: ["pass", "block"] }} readOnly={data.readOnly} onSet={(s) => switchStep(data.siteId!, n.id, s)} />
        )}
      </div>
      <div className={cn(state && "opacity-60")}>
        {(n.rules ?? []).map((r, i) => (
          <RuleRow key={r.id} owner={owner} cond={n} rule={r} index={i} anchor={anchor} readOnly={data.readOnly} connectable={connectable} />
        ))}
        {!data.readOnly && (
          <div className="border-t border-line px-2 py-1">
            <button type="button" onClick={(e) => (e.stopPropagation(), edit(owner, n.id, { add: true }))} className="nodrag flex h-6 items-center gap-1 rounded-md px-1.5 text-[11px] font-medium text-muted hover:bg-surface hover:text-ink">
              <Plus size={11} /> Add a rule
            </button>
          </div>
        )}
        {/* every request no rule takes */}
        <div className="relative rounded-b-xl border-t border-line bg-surface/70 py-2 pr-7 pl-3">
          <span className="text-[10.5px] font-bold tracking-wide text-muted uppercase">otherwise</span>
          <span className="ml-1.5 text-[11px] text-muted">everything else</span>
          <Handle id="else" type="source" position={Position.Right} isConnectable={connectable} title="Where every request no rule takes goes" className="!size-3 !border-2 !border-bg !bg-ink" style={{ top: "50%" }} />
        </div>
      </div>
    </div>
  );
}

export const InnerNode = memo(function InnerNode({ data }: NodeProps<TopoNode>) {
  if (data.inner?.kind === "condition") return <ConditionNode data={data} />;
  // A loose switch has no cables of its own yet: it looks like any step until it is wired in.
  return data.inner?.kind === "switch" && data.exits ? <SwitchNode data={data} /> : <StepNode data={data} />;
});

/** A switch: its ways out as rows, the picked one marked. A click on a row moves all traffic there. */
function SwitchNode({ data }: { data: TopoNode["data"] }) {
  const n = data.inner!;
  const exits = data.exits!;
  const tone = familyTone[stepFamily(n.kind)];
  const state = (n.state ?? "") as ApiStepState;
  const switchStep = useTopoActions((a) => a.switchStep);
  const pickExit = useTopoActions((a) => a.pickExit);
  const caption = state ? (data.off?.word ?? "off") : (data.warn ?? (data.front ? "every request" : "picked by hand"));
  // Dots come and go with the cables, so the map has to measure them again.
  const refresh = useUpdateNodeInternals();
  const key = exits.map((e) => e.id).join();
  useEffect(() => refresh(`in:${data.siteId}:${n.id}`), [key, refresh, data.siteId, n.id]);
  const dot = "!size-2.5 !border-2";
  return (
    <div
      className={cn(
        "node-card w-[196px] rounded-xl border bg-bg transition-[opacity,border-color,box-shadow] duration-200",
        data.hot ? cardHot : card,
        state === "block" && !data.hot && "border-err/50",
        data.unreached && !data.hot && "border-dashed opacity-55",
        data.dim && "opacity-20",
      )}
    >
      <Handle type="target" position={Position.Left} isConnectable={!data.readOnly} className="!size-2.5 !border-2 !border-bg !bg-ink-2" style={{ top: 22 }} />
      <div className="flex items-center gap-2.5 py-1.5 pr-2.5 pl-1.5">
        <span className={cn("grid size-7 shrink-0 place-items-center rounded-lg", tone.tile, state && "opacity-45")}>
          <StepGlyph node={n} size={14} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[12.5px] leading-tight font-semibold">{stepLabel(n)}</span>
          <span className={cn("block truncate text-[10.5px] leading-tight tracking-wide", state === "block" ? "text-err" : !state && data.warn ? "text-warn" : "text-muted uppercase")}>{caption}</span>
        </span>
        <StepSwitch state={state} off={data.off ?? { ways: ["block"] }} readOnly={data.readOnly} onSet={(s) => switchStep(data.siteId!, n.id, s)} />
      </div>
      <div role="radiogroup" aria-label="Where the switch sends traffic" className={cn("border-t border-line py-0.5", state && "opacity-60")}>
        {exits.map((e) => (
          <div key={e.id} className="relative pr-4 pl-1.5">
            <button
              type="button"
              role="radio"
              aria-checked={e.active}
              disabled={data.readOnly}
              title={e.active ? "All traffic goes here" : "Send all traffic here"}
              onClick={(ev) => (ev.stopPropagation(), !e.active && pickExit(data.siteId!, n.id, e.id))}
              className="nodrag flex h-6 w-full items-center gap-2 rounded-md px-1.5 text-left enabled:hover:bg-surface"
            >
              <span aria-hidden className={cn("size-2.5 shrink-0 rounded-full border-[1.5px]", e.active ? "border-ink bg-ink shadow-[inset_0_0_0_1.5px_white]" : "border-faint")} />
              <span className={cn("min-w-0 truncate text-[11.5px]", e.active ? "font-semibold" : "text-muted")}>{e.label}</span>
            </button>
            <Handle id={e.id} type="source" position={Position.Right} isConnectable={!data.readOnly} title="Drag to change where this exit goes" className={cn(dot, "!border-bg", e.active ? "!bg-ink" : "!bg-ink-2")} />
          </div>
        ))}
        {!data.readOnly && (
          <div className="relative pr-4 pl-3">
            <span className="flex h-6 items-center gap-2 text-[11px] text-faint">
              <Plus size={10} /> Drag to add an exit
            </span>
            <Handle id="new" type="source" position={Position.Right} isConnectable title="Drag to add an exit" className={cn(dot, "!border-dashed !border-ink !bg-bg")} />
          </div>
        )}
      </div>
    </div>
  );
}

function StepNode({ data }: { data: TopoNode["data"] }) {
  const n = data.inner!;
  const tone = familyTone[stepFamily(n.kind)];
  const out = forwards(n.kind);
  const state = (n.state ?? "") as ApiStepState;
  const switchStep = useTopoActions((a) => a.switchStep);
  const caption = data.draft ? "not connected" : state ? (data.off?.word ?? "off") : (data.warn ?? (data.front ? "every request" : tone.word));
  const ways = data.ways ? wayWords[data.ways] : null;
  return (
    <div
      className={cn(
        "node-card flex items-center gap-2.5 rounded-xl border bg-bg py-1.5 pr-2.5 pl-1.5 transition-[opacity,border-color,box-shadow,transform] duration-200 hover:-translate-y-0.5",
        data.hot ? cardHot : card,
        data.draft && !data.hot && "border-dashed shadow-none",
        state === "pass" && !data.hot && "border-dashed",
        state === "block" && !data.hot && "border-err/50",
        data.unreached && !data.hot && "border-dashed opacity-55",
        data.dim && "opacity-20",
      )}
    >
      <Handle type="target" position={Position.Left} isConnectable={!data.readOnly} className="!size-2.5 !border-2 !border-bg !bg-ink-2" />
      <span className={cn("grid size-7 shrink-0 place-items-center rounded-lg transition-opacity", tone.tile, (state || data.unreached) && "opacity-45")}>
        <StepGlyph node={n} size={14} />
      </span>
      <span className={cn("min-w-0", state === "pass" && "opacity-60")}>
        <span className={cn("block max-w-[160px] truncate text-[12.5px] leading-tight font-semibold", state === "pass" && "line-through decoration-faint")}>{stepLabel(n)}</span>
        <span
          className={cn(
            "block max-w-[160px] truncate text-[10.5px] leading-tight tracking-wide",
            state === "block" ? "text-err" : !data.draft && !state && data.warn ? "text-warn" : "text-muted uppercase",
          )}
        >
          {caption}
        </span>
      </span>
      {!data.draft && data.siteId && (
        <StepSwitch state={state} off={data.off ?? { ways: ["pass", "block"] }} readOnly={data.readOnly} onSet={(s, to) => switchStep(data.siteId!, n.id, s, to)} />
      )}
      {ways ? (
        <>
          {/* a copy or a match further along: one handle per way out, each its own cable */}
          <span aria-hidden className="pointer-events-none flex flex-col gap-[7px] text-right text-[9.5px] leading-none font-semibold tracking-wide text-faint uppercase">
            <span>{ways[0]}</span>
            <span>{ways[1]}</span>
          </span>
          <Handle id={ways[2]} type="source" position={Position.Right} isConnectable={!data.readOnly} title={ways[0]} className="!size-2.5 !border-2 !border-bg !bg-ink" style={{ top: "34%" }} />
          <Handle
            id={ways[3]}
            type="source"
            position={Position.Right}
            isConnectable={!data.readOnly}
            title={ways[1]}
            className={cn("!size-2.5 !border-2", data.ways === "copy" || data.ways === "ban" ? "!border-dashed !border-ink !bg-bg" : "!border-bg !bg-ink-2")}
            style={{ top: "68%" }}
          />
        </>
      ) : out ? (
        <Handle type="source" position={Position.Right} isConnectable={!data.readOnly} className="!size-2.5 !border-2 !border-bg !bg-ink" />
      ) : (
        <Handle type="source" position={Position.Right} isConnectable={false} className={hidden} />
      )}
    </div>
  );
}

/**
 * A detail card that lives on the map itself, beside what it describes: it pans and zooms with
 * the canvas and is dragged by its top bar. Wheel and clicks inside stay inside it.
 */
export const PopupNode = memo(function PopupNode({ data }: NodeProps<TopoNode>) {
  return (
    <div role="dialog" aria-label="Details" className="flex w-[360px] flex-col overflow-hidden rounded-2xl border border-line bg-bg shadow-[0_24px_60px_rgba(17,17,17,0.18)]" style={{ maxHeight: data.maxH ?? 580 }}>
      <div className="popup-drag relative flex h-7 shrink-0 cursor-grab items-center justify-center active:cursor-grabbing" title="Drag to move">
        <span className="h-1 w-10 rounded-full bg-line-strong" />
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
      </div>
      <div className="nodrag nowheel nopan min-h-0 flex-1 cursor-auto overflow-y-auto px-5 pt-1 pb-6">{data.content}</div>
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

/** How a copy and a switched-off cable are drawn, on the map and in its key (topology-view). */
export const COPY_STROKE = "#a3a39d";
export const COPY_DASH = "7 5";
export const OFF_STROKE = "#cfcfca";
export const OFF_DASH = "0.1 7";

export function TopoCable({ id, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, data, selected }: EdgeProps<TopoEdge>) {
  const [path, lx, ly] = getBezierPath({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition });
  const alarm = (data?.err ?? 0) >= 5;
  const status = data?.status;
  // Nothing moves on a cable that leads to something down, cut off, or not connected.
  const off = !!data?.off;
  const idle = !data || data.idle || off || status === "down" || status === "offline";
  const hot = selected || data?.hot;
  const stroke = data?.trail
    ? "var(--accent)"
    : off
      ? hot
        ? "var(--accent)"
        : OFF_STROKE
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
              : data?.shadow
                ? COPY_STROKE
                : idle
                  ? "#d6d6d1"
                  : "#bdbdb7";
  const width = data?.trail ? 5 : idle ? 2.5 : 3 + Math.min(4, Math.sqrt(data!.rps) / 4);
  // Three kinds of broken line, never alike: a copy is long dashes in a darker grey, a cable a
  // switched-off step leaves unused is a row of light dots, one to something down is short dashes.
  const dash = off ? OFF_DASH : status === "down" || status === "offline" ? "3 6" : data?.shadow ? COPY_DASH : undefined;
  // A cable a switched-off step leaves unused keeps its place and says so.
  const parts = [...(off && !data?.label?.includes("off") ? ["off"] : []), ...(data?.label?.split(" · ") ?? [])];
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
  // Where these run (the infrastructure view): a frame to look at.
  if (!data.groupId) {
    return (
      <div className={cn("size-full rounded-3xl border border-dashed border-line-strong bg-surface/70", data.dim && "opacity-30")}>
        <span className="absolute -top-3 left-4 flex max-w-[80%] items-center gap-1.5 truncate rounded-full border border-line bg-bg px-2.5 py-0.5 text-[12px] font-semibold text-ink-2 shadow-[0_2px_6px_rgba(17,17,17,0.06)]" title="Where these run">
          <Server size={12} strokeWidth={2} />
          {data.label}
        </span>
      </div>
    );
  }
  return <GroupFrame groupId={data.groupId} label={data.label ?? ""} dim={!!data.dim} readOnly={!!data.readOnly} />;
});

/**
 * A group you made, drawn around its members. It is taken by its name, by the strip along its top,
 * or by its edges: dragging moves everything in it. Its inside is open, so the map under it still
 * pans, selects and answers a right-click. Double-click the name to rename it; right-click for
 * rename and ungroup in a menu.
 */
function GroupFrame({ groupId, label, dim, readOnly }: { groupId: string; label: string; dim: boolean; readOnly: boolean }) {
  const edit = useTopoActions((a) => a.editGroup);
  const [editing, setEditing] = useState(false);
  const grip = "frame-drag pointer-events-auto absolute cursor-grab active:cursor-grabbing";
  const done = (value: string) => {
    setEditing(false);
    if (value.trim() && value.trim() !== label) edit(groupId, { rename: value.trim() });
  };
  return (
    <div className={cn("pointer-events-none relative size-full rounded-3xl border border-dashed border-accent/40 bg-accent-soft/40", dim && "opacity-30")}>
      <span aria-hidden className={cn(grip, "inset-x-0 top-0 h-10 rounded-t-3xl")} />
      <span aria-hidden className={cn(grip, "inset-y-0 left-0 w-3.5")} />
      <span aria-hidden className={cn(grip, "inset-y-0 right-0 w-3.5")} />
      <span aria-hidden className={cn(grip, "inset-x-0 bottom-0 h-3.5")} />
      {editing ? (
        <input
          autoFocus
          defaultValue={label}
          aria-label="Group name"
          onFocus={(e) => e.currentTarget.select()}
          onBlur={(e) => done(e.currentTarget.value)}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === "Enter") done(e.currentTarget.value);
            else if (e.key === "Escape") setEditing(false);
          }}
          className="nodrag nopan pointer-events-auto absolute -top-3.5 left-4 h-7 w-44 rounded-full border border-accent bg-bg px-3 text-[12px] font-semibold text-accent outline-none"
        />
      ) : (
        <span
          className={cn(grip, "-top-3 left-4 flex max-w-[80%] items-center gap-1.5 truncate rounded-full border border-accent/30 bg-bg px-2.5 py-0.5 text-[12px] font-semibold text-accent shadow-[0_2px_6px_rgba(17,17,17,0.06)]")}
          title={readOnly ? label : "Drag to move the group · double-click to rename · right-click for more"}
          onDoubleClick={() => !readOnly && setEditing(true)}
        >
          {label}
        </span>
      )}
    </div>
  );
}

/** A group block's name, typed in place: saved when you leave the field or press Enter. */
function BlockName({ id, name, readOnly, className }: { id: string; name: string; readOnly?: boolean; className?: string }) {
  const edit = useTopoActions((a) => a.editBlock);
  return (
    <input
      aria-label="Group block name"
      defaultValue={name}
      key={name}
      readOnly={readOnly}
      spellCheck={false}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") (e.target as HTMLInputElement).blur();
      }}
      onBlur={(e) => e.target.value.trim() && e.target.value.trim() !== name && edit(id, { rename: e.target.value })}
      className={cn("nodrag min-w-0 flex-1 truncate rounded bg-transparent px-1 font-semibold outline-none focus:bg-bg focus:ring-1 focus:ring-accent/40", className)}
    />
  );
}

/**
 * A group block: a named box that holds steps, with their cables, only to keep the map tidy
 * (traffic is the same). Open, it is a box behind its steps, moved by its bar; drop a step on
 * it to put it in. Folded, it is one small box: its steps out of sight, their cables meeting it.
 */
/** Where a block's n-th port sits, from its top: open, under its bar; folded, under its name. */
const FOLD_HEAD = 45; // the folded box's name row and the line under it
const FOLD_ROW = 24;
const portTop = (i: number, folded?: boolean) => (folded ? FOLD_HEAD + 4 + FOLD_ROW / 2 + i * FOLD_ROW : 62 + i * 30);
const portDot = "!size-3 !border-2 !border-bg !bg-ink";
/** an inner dot sits in the row of its port's name, so it moves along when the name gets longer */
const inRow = { position: "relative", top: "auto", left: "auto", right: "auto", transform: "none" } as const;

type BlockPort = { id: string; name?: string };
const portFallback = (dir: "in" | "out", i: number, n: number) => `${dir}${n > 1 ? ` ${i + 1}` : ""}`;

/** A port's name, typed in place like the block's: empty goes back to "in", "in 2"… */
function PortName({ block, dir, port, i, n, readOnly, folded }: { block: string; dir: "in" | "out"; port: BlockPort; i: number; n: number; readOnly?: boolean; folded?: boolean }) {
  const edit = useTopoActions((a) => a.editBlock);
  const was = port.name ?? "";
  return (
    <input
      aria-label={`Name of way ${dir} ${i + 1}`}
      defaultValue={was}
      key={was}
      placeholder={portFallback(dir, i, n)}
      readOnly={readOnly}
      spellCheck={false}
      maxLength={40}
      title={readOnly ? port.name : `${port.name ?? portFallback(dir, i, n)} · click to name this way ${dir}`}
      onKeyDown={(e) => {
        e.stopPropagation();
        const el = e.target as HTMLInputElement;
        if (e.key === "Escape") el.value = was;
        if (e.key === "Enter" || e.key === "Escape") el.blur();
      }}
      onBlur={(e) => e.target.value.trim() !== was && edit(block, { renamePort: { dir, id: port.id, name: e.target.value } })}
      className={cn(
        "nodrag h-5 min-w-5 truncate rounded-full border px-1.5 text-[11px] font-medium outline-none [field-sizing:content] placeholder:text-muted focus:border-accent/50 focus:bg-bg focus:ring-1 focus:ring-accent/30",
        folded ? "max-w-[100px] border-transparent bg-transparent text-ink-2 hover:bg-surface" : "max-w-[132px] border-line-strong bg-bg text-ink-2",
        dir === "out" && "text-right",
        readOnly && "cursor-default",
      )}
    />
  );
}

/**
 * A block's ports, on its sides: ways in on the left, ways out on the right, each with a name.
 * Each has a dot outside (cables from beyond the block come in, or go on) and, while it is
 * open, a dot inside next to its name (to the steps within, or from them). Like ports on a box:
 * a cable goes in through one, on through the steps inside, and out through another.
 */
function BlockPorts({ data, folded }: { data: TopoNode["data"]; folded?: boolean }) {
  const edit = useTopoActions((a) => a.editBlock);
  const id = data.blockId!;
  const ins = data.ports?.ins ?? [{ id: "i1" }];
  const outs = data.ports?.outs ?? [{ id: "o1" }];
  const can = !data.readOnly;
  const row = (dir: "in" | "out", p: BlockPort, i: number, n: number) => (
    <span
      className={cn("group/port absolute flex h-5 items-center gap-1", dir === "in" ? "left-2.5" : "right-2.5 flex-row-reverse")}
      style={{ top: portTop(i, folded) - 10 }}
    >
      {can && !folded && n > 1 && (
        <button
          type="button"
          aria-label={`Remove way ${dir} ${p.name ?? i + 1}`}
          title={`Remove this way ${dir}`}
          onClick={(e) => (e.stopPropagation(), edit(id, { removePort: { dir, id: p.id } }))}
          className="nodrag grid size-4 shrink-0 place-items-center rounded text-faint opacity-0 transition-opacity group-hover/port:opacity-100 hover:text-err"
        >
          <X size={10} />
        </button>
      )}
      <PortName block={id} dir={dir} port={p} i={i} n={n} readOnly={!can} folded={folded} />
      {!folded &&
        (dir === "in" ? (
          <Handle id={`in:${p.id}:inner`} type="source" position={Position.Right} isConnectable={can} title="Way in: on to a step inside" className="!size-2.5 shrink-0 !border-2 !border-bg !bg-ink-2" style={inRow} />
        ) : (
          <Handle id={`out:${p.id}:inner`} type="target" position={Position.Left} isConnectable={can} title="Way out: from a step inside" className="!size-2.5 shrink-0 !border-2 !border-bg !bg-ink-2" style={inRow} />
        ))}
    </span>
  );
  return (
    <>
      {ins.map((p, i) => (
        <span key={`in-${p.id}`}>
          <Handle id={`in:${p.id}:outer`} type="target" position={Position.Left} isConnectable={can} title={`Way in${p.name ? ` “${p.name}”` : ""}: cables from outside the block`} className={portDot} style={{ top: portTop(i, folded) }} />
          {row("in", p, i, ins.length)}
        </span>
      ))}
      {outs.map((p, i) => (
        <span key={`out-${p.id}`}>
          <Handle id={`out:${p.id}:outer`} type="source" position={Position.Right} isConnectable={can} title={`Way out${p.name ? ` “${p.name}”` : ""}: on to what is beyond the block`} className={portDot} style={{ top: portTop(i, folded) }} />
          {row("out", p, i, outs.length)}
        </span>
      ))}
    </>
  );
}

export const BlockNode = memo(function BlockNode({ id: nodeId, data }: NodeProps<TopoNode>) {
  const edit = useTopoActions((a) => a.editBlock);
  const id = data.blockId!;
  const word = `${data.count ?? 0} ${data.count === 1 ? "item" : "items"}`;
  const portsDown = Math.max(data.ports?.ins.length ?? 1, data.ports?.outs.length ?? 1);
  // Its inner dots move with the names next to them: the map has to measure them again.
  const refresh = useUpdateNodeInternals();
  const shape = JSON.stringify([data.collapsed, data.ports]);
  useEffect(() => {
    refresh(nodeId);
  }, [refresh, nodeId, shape]);
  const toggle = (
    <button
      type="button"
      aria-label={data.collapsed ? "Open the block" : "Fold the block"}
      title={data.collapsed ? "Open" : "Fold into one box"}
      onClick={(e) => {
        e.stopPropagation();
        edit(id, { toggle: true });
      }}
      className="nodrag grid size-7 shrink-0 place-items-center rounded-lg text-muted transition-colors hover:bg-surface hover:text-ink"
    >
      {data.collapsed ? <ChevronDown size={15} /> : <ChevronUp size={15} />}
    </button>
  );
  if (data.collapsed) {
    // Folded: its name and what is in it on top; under it, its ways in and out by name, each
    // in line with its dot.
    const inside = data.inside?.length ? data.inside.join(" · ") : word;
    return (
      <div className={cn("node-card relative w-[264px] rounded-xl border border-line-strong bg-bg transition-opacity", card, data.dim && "opacity-20")}>
        <BlockPorts data={data} folded />
        {/* cables of its steps that go elsewhere than its ports meet the box here */}
        <Handle id="fold:in" type="target" position={Position.Left} isConnectable={false} className={hidden} style={{ top: 22 }} />
        <Handle id="fold:out" type="source" position={Position.Right} isConnectable={false} className={hidden} style={{ top: 22 }} />
        <div className="flex h-11 items-center gap-2 border-b border-line pr-1 pl-2">
          <span className="relative grid size-7 shrink-0 place-items-center rounded-lg bg-surface-2 text-ink-2">
            <SquareDashed size={14} strokeWidth={1.8} />
            <span className="absolute -right-1.5 -bottom-1 min-w-4 rounded-full border border-bg bg-ink px-1 text-center text-[9.5px] leading-[14px] font-semibold text-bg tabular-nums">{data.count ?? 0}</span>
          </span>
          <span className="min-w-0 flex-1">
            <BlockName id={id} name={data.label ?? ""} readOnly={data.readOnly} className="block w-full text-[12.5px] leading-tight" />
            <span className="block truncate px-1 text-[11px] leading-tight text-muted" title={data.inside?.join("\n")}>
              {inside}
            </span>
          </span>
          {toggle}
        </div>
        <div style={{ height: portsDown * FOLD_ROW + 8 }} />
      </div>
    );
  }
  return (
    <div
      data-block-drop={id}
      className={cn("group/block relative size-full rounded-2xl border border-line-strong bg-bg/55 shadow-[0_1px_2px_rgba(17,17,17,0.04)] transition-opacity", data.dim && "opacity-30")}
      style={{ minHeight: portTop(portsDown - 1) + 40 }}
    >
      <BlockPorts data={data} />
      {!data.readOnly && (
        <div className="nodrag absolute right-3 bottom-2 left-3 flex justify-between opacity-0 transition-opacity group-hover/block:opacity-100">
          <button type="button" onClick={(e) => (e.stopPropagation(), edit(id, { addPort: "in" }))} className="flex h-6 items-center gap-1 rounded-md bg-bg/80 px-1.5 text-[11px] font-medium text-muted hover:text-ink">
            <Plus size={11} /> in
          </button>
          <button type="button" onClick={(e) => (e.stopPropagation(), edit(id, { addPort: "out" }))} className="flex h-6 items-center gap-1 rounded-md bg-bg/80 px-1.5 text-[11px] font-medium text-muted hover:text-ink">
            <Plus size={11} /> out
          </button>
        </div>
      )}
      {/* Pull a corner or an edge to make it bigger (it never gets smaller than its steps). */}
      <NodeResizer
        isVisible={!data.readOnly}
        minWidth={220}
        minHeight={120}
        color="transparent"
        handleClassName="!size-3 !rounded-[4px] !border-2 !border-bg !bg-line-strong opacity-0 transition-opacity group-hover/block:opacity-100 hover:!bg-ink"
        lineClassName="!border-transparent"
        onResizeStart={() => edit(id, { resizeStart: true })}
        onResize={(_, p) => edit(id, { resize: { x: p.x, y: p.y, width: p.width, height: p.height } })}
      />
      <div className="block-drag flex h-10 cursor-grab items-center gap-2 rounded-t-2xl border-b border-line bg-surface/80 pr-1.5 pl-3 active:cursor-grabbing" title="Drag to move the block with its steps">
        <SquareDashed size={14} strokeWidth={1.8} className="shrink-0 text-muted" />
        <BlockName id={id} name={data.label ?? ""} readOnly={data.readOnly} className="text-[13px]" />
        <span className="shrink-0 text-[11.5px] text-muted">{word}</span>
        {toggle}
      </div>
      {!data.count && <p className="px-20 py-3 text-[12px] text-muted">Drag steps here, and cable them to the ways in and out. Fold the block to keep the map short.</p>}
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

export const topoNodeTypes = { site: SiteNode, target: TargetNode, inner: InnerNode, visitors: VisitorsNode, popup: PopupNode, frame: FrameNode, note: NoteNode, block: BlockNode };
export const topoEdgeTypes = { topo: TopoCable };
