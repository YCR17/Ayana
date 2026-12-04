"use client";

import { BaseEdge, EdgeLabelRenderer, getBezierPath, getSmoothStepPath, type EdgeProps } from "@xyflow/react";
import { cn } from "@/lib/format";
import type { FlowEdge } from "./graph";
import { useEditor } from "./store";

/** Seconds for one particle step: ~2 s at 1 req/s, ~0.5 s at 1k req/s. */
const flowSeconds = (rps: number) => Math.min(2.2, Math.max(0.45, 2.2 - 0.55 * Math.log10(rps + 1)));

// One number per line at most: the split weight. Full telemetry lives in the drawer.
export function TelemetryEdge({ id, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, data, selected }: EdgeProps<FlowEdge>) {
  const live = useEditor((s) => s.live);
  const [path, lx, ly] = getBezierPath({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition });
  const alarm = (data?.err ?? 0) >= 5;
  const idle = !data || data.rps === 0 || data.weight === 0;
  const stroke = selected ? "var(--accent)" : alarm ? "var(--err)" : idle ? "#dcdcd8" : "#b5b5b0";
  const width = idle ? 1.5 : 1.5 + Math.min(4, Math.sqrt(data!.rps) / 6);

  return (
    <>
      <BaseEdge
        id={id}
        path={path}
        style={{ stroke, strokeWidth: width, strokeOpacity: alarm ? 0.7 : 1, strokeDasharray: data?.shadow ? "4 5" : undefined }}
        interactionWidth={20}
      />
      {!idle && (
        // requests travelling along the cable: busier lines run faster; copies run faint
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
      {data?.weight !== undefined && (
        <EdgeLabelRenderer>
          <span
            className={cn(
              "nodrag nopan pointer-events-none absolute rounded-full bg-bg px-1.5 text-[12px] font-medium",
              alarm ? "text-err" : data.weight === 0 ? "text-faint" : "text-ink",
            )}
            style={{ transform: `translate(-50%, -50%) translate(${lx}px, ${ly}px)` }}
          >
            {data.weight}%
          </span>
        </EdgeLabelRenderer>
      )}
    </>
  );
}

/** The fixed lanes: a thick ink rail with traffic running along it. */
export function RailEdge({ id, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition }: EdgeProps<FlowEdge>) {
  const live = useEditor((s) => s.live);
  const [path] = getSmoothStepPath({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, borderRadius: 24 });
  return (
    <>
      <BaseEdge id={id} path={path} style={{ stroke: "var(--ink)", strokeWidth: 3 }} />
      <path d={path} fill="none" stroke="#fff" strokeWidth={1.5} strokeLinecap="round" strokeDasharray="4 20" className={cn("edge-flow pointer-events-none", !live && "edge-flow--paused")} style={{ animationDuration: "0.8s" }} />
    </>
  );
}

export const edgeTypes = { telemetry: TelemetryEdge, rail: RailEdge };
