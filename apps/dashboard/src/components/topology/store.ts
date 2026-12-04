"use client";

import { createContext, useContext } from "react";
import { createStore, useStore } from "zustand";
import {
  addEdge,
  applyEdgeChanges,
  applyNodeChanges,
  type Connection,
  type EdgeChange,
  type NodeChange,
} from "@xyflow/react";
import type { Domain, PipelineConfig, PipelineSlotId } from "@/lib/types";
import type { ApiService } from "@/lib/api-types";
import { buildGraph, hasSource, nodeDefaults, type FlowEdge, type FlowNode, type FlowNodeData, type NodeKind } from "./graph";

export type Selection = { type: "slot"; id: PipelineSlotId | "tls" } | { type: "node"; id: string } | { type: "edge"; id: string } | null;

export interface EditorState {
  domain: Domain;
  version: number;
  pipeline: PipelineConfig;
  nodes: FlowNode[];
  edges: FlowEdge[];
  selection: Selection;
  changes: string[];
  live: boolean;
  lastApplied: string | null;

  onNodesChange: (c: NodeChange<FlowNode>[]) => void;
  onEdgesChange: (c: EdgeChange<FlowEdge>[]) => void;
  onConnect: (c: Connection) => void;
  isValidConnection: (c: Connection | FlowEdge) => boolean;
  select: (s: Selection) => void;
  setSlot: <K extends PipelineSlotId>(id: K, patch: Partial<PipelineConfig[K]>, note: string) => void;
  updateNode: (id: string, patch: Partial<FlowNodeData>, note?: string) => void;
  setWeight: (edgeId: string, weight: number) => void;
  addNode: (kind: NodeKind, position: { x: number; y: number }, data?: Partial<FlowNodeData>) => void;
  removeSelected: () => void;
  toggleLive: () => void;
  tick: () => void;
  /** live numbers from the edge, keyed by edge id */
  setEdgeStats: (stats: Record<string, { rps: number; p95_ms: number; error_pct: number }>) => void;
  /** load a newer version from the edge (only called when nothing is pending) */
  reset: (domain: Domain, services: ApiService[]) => void;
  discard: () => void;
  apply: () => void;
}

let seq = 0;
const uid = (p: string) => `${p}-${Date.now().toString(36)}-${(seq++).toString(36)}`;

function nameOf(nodes: FlowNode[], id: string) {
  return nodes.find((n) => n.id === id)?.data.title ?? id;
}

export function createEditorStore(domain: Domain, services: ApiService[] = []) {
  const initial = buildGraph(domain, services);

  return createStore<EditorState>()((set, get) => ({
    domain,
    version: domain.version ?? 14,
    pipeline: structuredClone(domain.pipeline),
    nodes: initial.nodes,
    edges: initial.edges,
    selection: null,
    changes: [],
    live: true,
    lastApplied: null,

    onNodesChange: (c) => {
      const removed = c.filter((x) => x.type === "remove").map((x) => nameOf(get().nodes, x.id));
      set((s) => ({
        nodes: applyNodeChanges(c, s.nodes),
        changes: removed.length ? [...s.changes, ...removed.map((r) => `Removed ${r}`)] : s.changes,
        selection: removed.length ? null : s.selection,
      }));
    },

    onEdgesChange: (c) => {
      const removed = c.filter((x) => x.type === "remove");
      set((s) => ({
        edges: applyEdgeChanges(c, s.edges),
        changes: removed.length
          ? [
              ...s.changes,
              ...removed.map((x) => {
                const e = s.edges.find((y) => y.id === x.id);
                return e ? `Disconnected ${nameOf(s.nodes, e.source)} → ${nameOf(s.nodes, e.target)}` : "Disconnected route";
              }),
            ]
          : s.changes,
      }));
    },

    isValidConnection: (c) => {
      const { nodes, edges } = get();
      if (c.source === c.target) return false;
      const src = nodes.find((n) => n.id === c.source);
      const tgt = nodes.find((n) => n.id === c.target);
      if (!src || !tgt) return false;
      if (!hasSource[src.data.kind] || ["router", "station", "terminal"].includes(tgt.data.kind)) return false;
      return !edges.some((e) => e.source === c.source && e.target === c.target);
    },

    onConnect: (c) => {
      const s = get();
      if (!s.isValidConnection(c)) return;
      const src = s.nodes.find((n) => n.id === c.source)!;
      const siblings = s.edges.filter((e) => e.source === c.source && e.type !== "rail");

      // A new cable carries the traffic that reaches its source: all of it for a single-output
      // step, a fair share when the router fans out. Real numbers replace this once telemetry arrives.
      const inflow =
        src.data.kind === "router"
          ? s.domain.stats.rps
          : s.edges.filter((e) => e.target === c.source && e.type !== "rail").reduce((a, e) => a + (e.data?.rps ?? 0), 0);
      const share = src.data.kind === "router" ? Math.max(1, Math.round(inflow / (siblings.length + 1))) : Math.max(1, inflow);
      const target = s.nodes.find((n) => n.id === c.target);
      const p95 = target?.data.kind === "mock" ? 2 : Math.round(s.domain.stats.p95_ms * (src.data.kind === "chaos" ? 1 + (src.data.latency_ms ?? 0) / 100 : 1));
      const err = src.data.kind === "chaos" ? (src.data.error_rate_pct ?? 0) : target?.data.health === "down" ? 100 : 0.2;

      let edges = s.edges;
      const data = { rps: share, p95, err, shadow: src.data.kind === "mirror" } as FlowEdge["data"];

      if (src.data.kind === "splitter") {
        // A new branch starts at 0% so traffic only moves when the operator says so.
        data!.weight = 0;
      } else if (src.data.kind !== "router" && siblings.length > 0) {
        // Single-output nodes: re-wiring the cable replaces the old target (abc-1 → abc-2).
        edges = edges.filter((e) => e.source !== c.source);
      }

      const from = src.data.title;
      const to = nameOf(s.nodes, c.target);
      set({
        edges: addEdge({ ...c, id: uid("e"), type: "telemetry", data }, edges),
        changes: [...s.changes, `Connected ${from} → ${to}`],
      });
    },

    select: (selection) => set({ selection }),

    setSlot: (id, patch, note) =>
      set((s) => ({
        pipeline: { ...s.pipeline, [id]: { ...s.pipeline[id], ...patch } },
        changes: [...s.changes, note],
      })),

    updateNode: (id, patch, note) =>
      set((s) => ({
        nodes: s.nodes.map((n) => (n.id === id ? { ...n, data: { ...n.data, ...patch } } : n)),
        changes: note ? [...s.changes, note] : s.changes,
      })),

    setWeight: (edgeId, weight) =>
      set((s) => {
        const edge = s.edges.find((e) => e.id === edgeId);
        if (!edge) return s;
        const siblings = s.edges.filter((e) => e.source === edge.source && e.id !== edgeId);
        const rest = 100 - weight;
        const restOld = siblings.reduce((a, e) => a + (e.data?.weight ?? 0), 0);
        let remaining = rest;
        const next = new Map<string, number>([[edgeId, weight]]);
        siblings.forEach((e, i) => {
          const w =
            i === siblings.length - 1
              ? remaining
              : Math.round(restOld > 0 ? ((e.data?.weight ?? 0) / restOld) * rest : rest / siblings.length);
          next.set(e.id, w);
          remaining -= w;
        });
        const total = s.domain.stats.rps;
        const label = `Weight ${nameOf(s.nodes, edge.target)} → ${weight}%`;
        const changes = s.changes.at(-1)?.startsWith(`Weight ${nameOf(s.nodes, edge.target)}`)
          ? [...s.changes.slice(0, -1), label]
          : [...s.changes, label];
        return {
          edges: s.edges.map((e) =>
            next.has(e.id) ? { ...e, data: { ...e.data!, weight: next.get(e.id)!, rps: Math.round((total * next.get(e.id)!) / 100) } } : e,
          ),
          changes,
        };
      }),

    addNode: (kind, position, data) => {
      const id = uid(kind);
      const base = kind in nodeDefaults ? nodeDefaults[kind as keyof typeof nodeDefaults] : {};
      const node: FlowNode = { id, type: "flow", position, data: { kind, title: kind, ...base, ...data } as FlowNodeData };
      set((s) => ({
        nodes: [...s.nodes.map((n) => ({ ...n, selected: false })), { ...node, selected: true }],
        selection: { type: "node", id },
        changes: [...s.changes, `Added ${node.data.title}`],
      }));
    },

    removeSelected: () => {
      const { selection, nodes, edges } = get();
      if (selection?.type !== "node" || selection.id === "router") return;
      const title = nameOf(nodes, selection.id);
      set((s) => ({
        nodes: nodes.filter((n) => n.id !== selection.id),
        edges: edges.filter((e) => e.source !== selection.id && e.target !== selection.id),
        selection: null,
        changes: [...s.changes, `Removed ${title}`],
      }));
    },

    toggleLive: () => set((s) => ({ live: !s.live })),

    tick: () =>
      set((s) => ({
        edges: s.edges.map((e) => {
          if (!e.data || e.data.rps === 0) return e;
          const j = (r: number) => 1 + (Math.random() - 0.5) * r;
          return {
            ...e,
            data: {
              ...e.data,
              rps: Math.max(1, Math.round(e.data.rps * j(0.12))),
              p95: e.data.p95 ? Math.max(1, Math.round(e.data.p95 * j(0.1))) : 0,
              err: e.data.err ? Math.max(0, +(e.data.err * j(0.2)).toFixed(1)) : 0,
            },
          };
        }),
      })),

    setEdgeStats: (stats) =>
      set((s) => ({
        edges: s.edges.map((e) => {
          const st = stats[e.id];
          if (e.type === "rail" || !e.data) return e;
          return { ...e, data: { ...e.data, rps: st ? Math.round(st.rps * 10) / 10 : 0, p95: st ? Math.round(st.p95_ms) : 0, err: st ? Math.round(st.error_pct * 10) / 10 : 0 } };
        }),
      })),

    reset: (next, svcs) => {
      const fresh = buildGraph(next, svcs);
      set({ domain: next, version: next.version ?? 0, pipeline: structuredClone(next.pipeline), nodes: fresh.nodes, edges: fresh.edges, changes: [] });
    },

    discard: () => {
      const current = get().domain;
      const fresh = buildGraph(current, services);
      set({ pipeline: structuredClone(current.pipeline), nodes: fresh.nodes, edges: fresh.edges, changes: [], selection: null });
    },

    apply: () =>
      set((s) => ({
        version: s.version + 1,
        changes: [],
        lastApplied: `Snapshot v${s.version + 1} applied · routes swapped in memory`,
      })),
  }));
}

export type EditorStore = ReturnType<typeof createEditorStore>;

export const EditorContext = createContext<EditorStore | null>(null);

export function useEditor<T>(selector: (s: EditorState) => T): T {
  const store = useContext(EditorContext);
  if (!store) throw new Error("useEditor outside EditorContext");
  return useStore(store, selector);
}
