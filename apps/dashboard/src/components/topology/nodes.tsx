"use client";

import { memo } from "react";
import { Handle, Position, type NodeProps } from "@xyflow/react";
import {
  Braces,
  Container,
  Copy,
  CornerUpRight,
  Database,
  Link2,
  EyeOff,
  Filter,
  Gauge,
  Globe,
  KeyRound,
  Laptop,
  Lock,
  Server,
  ShieldCheck,
  Split,
  Users,
  Waypoints,
  Zap,
  type LucideIcon,
} from "lucide-react";
import type { PipelineSlotId } from "@/lib/types";
import { cn } from "@/lib/format";
import { hasSource, STATION_W, type FlowNode, type NodeKind } from "./graph";
import { useEditor } from "./store";

export const kindMeta: Record<NodeKind, { label: string; icon: LucideIcon }> = {
  router: { label: "Router", icon: Waypoints },
  match: { label: "Header match", icon: Filter },
  splitter: { label: "Traffic split", icon: Split },
  upstream: { label: "Service", icon: Server },
  mirror: { label: "Shadow copy", icon: Copy },
  tunnel: { label: "Local tunnel", icon: Laptop },
  mock: { label: "Mock", icon: Braces },
  chaos: { label: "Fault", icon: Zap },
  redirect: { label: "Redirect", icon: CornerUpRight },
  station: { label: "Check", icon: ShieldCheck },
  terminal: { label: "Visitors", icon: Users },
};

const slotIcon: Record<PipelineSlotId | "tls", LucideIcon> = {
  tls: Lock,
  rate_limit: Gauge,
  geo_ip: Globe,
  cache: Database,
  waf: ShieldCheck,
  auth: KeyRound,
  sanitizer: EyeOff,
};

// Rail handles are anchors only: never shown, never connectable.
const hidden = "!pointer-events-none !opacity-0";

/** A fixed check on the request or response lane. Filled = on, outline = off. */
const Station = memo(function Station({ data }: NodeProps<FlowNode>) {
  const on = useEditor((s) => (data.slot === "tls" ? true : s.pipeline[data.slot as PipelineSlotId].enabled));
  const Icon = slotIcon[data.slot!];
  const back = data.returning;
  return (
    <div className="group flex flex-col items-center gap-2" style={{ width: STATION_W }}>
      <Handle id="in" type="target" position={back ? Position.Right : Position.Left} isConnectable={false} className={hidden} style={{ top: 20 }} />
      <span
        className={cn(
          "node-card grid size-10 place-items-center rounded-xl border-2 transition-[transform,box-shadow] duration-150 group-hover:-translate-y-0.5",
          on ? "border-ink bg-ink text-white shadow-[0_6px_16px_rgba(17,17,17,0.18)]" : "border-line-strong bg-bg text-faint",
        )}
      >
        <Icon size={17} strokeWidth={1.7} />
      </span>
      <span className={cn("text-[12.5px] whitespace-nowrap", on ? "font-medium text-ink" : "text-faint line-through decoration-faint/60")}>{data.title}</span>
      <Handle id="out" type="source" position={back ? Position.Left : Position.Right} isConnectable={false} className={hidden} style={{ top: 20 }} />
    </div>
  );
});

const Terminal = memo(function Terminal({ data }: NodeProps<FlowNode>) {
  const back = data.returning;
  return (
    <div className="flex flex-col items-center gap-2" style={{ width: STATION_W }}>
      {back && <Handle id="in" type="target" position={Position.Right} isConnectable={false} className={hidden} style={{ top: 20 }} />}
      <span className="grid size-10 place-items-center text-muted">
        <Users size={20} strokeWidth={1.5} />
      </span>
      <span className="text-[12.5px] text-muted">{data.title}</span>
      {!back && <Handle id="out" type="source" position={Position.Right} isConnectable={false} className={hidden} style={{ top: 20 }} />}
    </div>
  );
});

function Pill({ data }: NodeProps<FlowNode>) {
  const Icon =
    data.kind === "upstream" && data.source === "address" ? Link2 : data.kind === "upstream" && data.source === "container" ? Container : kindMeta[data.kind].icon;
  const isRouter = data.kind === "router";
  const bad = data.kind === "upstream" && data.health && data.health !== "healthy";
  const down = data.health === "down";

  return (
    <div
      className={cn(
        "node-card relative flex items-center gap-3 rounded-full border py-1.5 pr-4 pl-1.5 shadow-[0_1px_2px_rgba(17,17,17,0.05),0_8px_20px_rgba(17,17,17,0.06)] transition-[border-color,box-shadow,transform] duration-150 hover:-translate-y-0.5",
        isRouter ? "border-accent bg-accent text-white" : "border-line-strong bg-bg",
        bad && (down ? "border-err" : "border-warn"),
      )}
    >
      {isRouter ? (
        <Handle id="lane" type="target" position={Position.Left} isConnectable={false} className={hidden} />
      ) : (
        <Handle type="target" position={Position.Left} />
      )}
      <span className={cn("grid size-8 shrink-0 place-items-center rounded-full", isRouter ? "bg-white/15" : "bg-surface text-ink-2")}>
        <Icon size={16} strokeWidth={1.6} />
      </span>
      <span className={cn("text-[14px] font-medium whitespace-nowrap", bad && (down ? "text-err" : "text-warn"))}>{data.title}</span>
      {hasSource[data.kind] && <Handle type="source" position={Position.Right} />}
      {isRouter && <Handle id="back" type="source" position={Position.Bottom} isConnectable={false} className={hidden} />}
    </div>
  );
}

export const FlowNodeView = memo(function FlowNodeView(props: NodeProps<FlowNode>) {
  if (props.data.kind === "station") return <Station {...props} />;
  if (props.data.kind === "terminal") return <Terminal {...props} />;
  return <Pill {...props} />;
});

export const nodeTypes = { flow: FlowNodeView };
