"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "@/lib/nav";
import { Background, BackgroundVariant, MiniMap, ReactFlow, ReactFlowProvider, useNodesInitialized, useReactFlow, type Connection, type Edge, type NodeChange } from "@xyflow/react";
import {
  ArrowUpRight,
  Asterisk,
  Check,
  ChevronDown,
  ChevronUp,
  ClipboardCopy,
  ClipboardPaste,
  Download,
  Eye,
  EyeOff,
  Globe,
  Grid3x3,
  Group,
  History,
  Laptop,
  Map as MapIcon,
  Maximize,
  Maximize2,
  Minimize,
  Pencil,
  Plus,
  PlugZap,
  Redo2,
  Rewind,
  Search,
  Send,
  Server,
  SquareDashed,
  StickyNote,
  Trash2,
  TriangleAlert,
  Undo2,
  Unplug,
  WandSparkles,
  X,
  type LucideIcon,
} from "lucide-react";
import type { ApiDomain, ApiNode, ApiStepState } from "@/lib/api-types";
import { api, apiEnabled, type ApiError } from "@/lib/api";
import { addOtherSites, applyChangeset, useEdgeState } from "@/lib/edge-ops";
import { ANY_HOST, siteName } from "@/lib/site-address";
import { cn, fmtMs, fmtPct, fmtRps } from "@/lib/format";
import { MotionToggle } from "@/components/ui/motion-toggle";
import {
  addPort,
  addStep,
  adoptDraft,
  analyse,
  detachStep,
  findStep,
  insertStep,
  newInside,
  propsOf,
  putInside,
  takeOut,
  addRule,
  removeRule,
  moveRule,
  updateRule,
  connect,
  draftNode,
  fedBySite,
  frontOf,
  isSiteWide,
  newDraft,
  type Draft,
  disconnect,
  layout,
  removeStep,
  reroute,
  setEdgeWeight,
  setStepState,
  stepChoices,
  frontCable,
  FRONT_CABLE,
  stepLabel,
  stepWord,
  filterMap,
  cabledTargets,
  SITE_H,
  type WayHandle,
  manyOut,
  nameCable,
  setActive,
  promoteEdge,
  swapBranches,
  type StepKind,
  tunKey,
  unwire,
  updateStep,
  wire,
  withoutHTTPS,
  type EdgeStatsMap,
  type Link as TopoLink,
  type StepChoice,
  type Target,
  type TopoEdge,
  type TopoNode,
  type Trail,
} from "./model";
import { COPY_DASH, COPY_STROKE, OFF_DASH, OFF_STROKE, STEP_MIME, topoEdgeTypes, topoNodeTypes, useTopoActions, useTopoMotion, type BlockOp } from "./views";
import { TagFilter } from "./tag-filter";
import { Timeline, type Preview } from "./timeline";
import { TestPanel, ThroughCable } from "./test-panel";
import { EditSite } from "@/components/sites/edit-site";
import { downloadPng, downloadSvg, mapSvg } from "./export";
import { loadLayout, saveLayout, type RouteTemplate, type TopoBlock, type TopoGroup, type TopoLayout, type TopoNote, type TopoPort } from "@/lib/topo-layout";
import { useSystem } from "@/lib/system";
import { CablePanel, familyTone, nodeName, StepGrid, StepPanel } from "./panels";

/** Where a popup hangs: a node on the map (it follows drags), or the point a cable was clicked. */
type Anchor = string | { x: number; y: number };

type Selected =
  | { kind: "site"; id: string; at: Anchor }
  | { kind: "target"; key: string; at: Anchor }
  | { kind: "step"; site: string; node: string; at: Anchor }
  | { kind: "draft"; id: string; at: Anchor }
  | { kind: "cable"; site: string; edge: string; at: Anchor }
  | { kind: "wire"; block: string; wire: string; at: Anchor }
  | { kind: "test"; site: string; at: Anchor }
  | null;

/** The last hour of traffic, minute by minute (GET /v1/history/traffic), for replaying the map. */
type Traffic = {
  minutes: number[];
  sites: Record<string, { rps: number[]; error_pct: number[] }>;
  edges: Record<string, Record<string, { rps: number[]; error_pct: number[] }>>;
};

/** Everything an edit on the map can change, kept for undo and redo. */
type Snap = {
  pending: Record<string, ApiDomain>;
  log: string[];
  drafts: Draft[];
  positions: Record<string, { x: number; y: number }>;
  placed: string[] | null;
  notes: TopoNote[];
  groups: TopoGroup[];
  blocks: TopoBlock[];
};

const uidShort = () => Math.random().toString(36).slice(2, 8);

/** A group block's ports: one way in and one way out, unless more were added. */
const portsOf = (b: TopoBlock): { ins: TopoPort[]; outs: TopoPort[] } => ({ ins: b.ins ?? [{ id: "i1" }], outs: b.outs ?? [{ id: "o1" }] });

/** A right-click menu, at a point inside the map. */
type Menu = { x: number; y: number; flow: { x: number; y: number }; on: { kind: "pane" } | { kind: "node"; node: TopoNode } | { kind: "edge"; edge: TopoEdge } };

const samePositions = (a: Record<string, { x: number; y: number }>, b: Record<string, { x: number; y: number }>) => {
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  return ka.every((k) => b[k] && Math.round(b[k].x) === Math.round(a[k].x) && Math.round(b[k].y) === Math.round(a[k].y));
};


/** What a loose step is shown as belonging to, in its popup. */
const looseSite: ApiDomain = {
  id: "loose",
  host: "Not connected yet",
  aliases: [],
  cert: { mode: "none" },
  pipeline: {} as ApiDomain["pipeline"],
  routes: { nodes: [], edges: [] },
  placeholder: { kind: "soon" },
  response_sanitizer: [],
  version: 0,
  updated_at: "",
};

const typing = (t: EventTarget | null) => t instanceof HTMLElement && (t.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(t.tagName));

/** "site:S" → router of S; "in:S:N" → node N of S; "t:local:S:N" → node N of S. */
function routeEnd(id: string, sites: ApiDomain[]): { site: string; node: string } | null {
  if (id.startsWith("site:")) {
    const s = sites.find((x) => x.id === id.slice(5));
    const r = s?.routes.nodes.find((n) => n.kind === "router");
    return s ? { site: s.id, node: r?.id ?? "router" } : null;
  }
  if (id.startsWith("in:") || id.startsWith("t:local:")) {
    const parts = id.startsWith("in:") ? id.slice(3).split(":") : id.slice(8).split(":");
    return { site: parts[0], node: parts.slice(1).join(":") };
  }
  return null;
}

/** The canvas id of a route node: shared-looking ends live on the right, steps in the middle. */
function canvasIdOf(site: ApiDomain, nodeId: string) {
  const n = site.routes.nodes.find((x) => x.id === nodeId);
  if (!n || n.kind === "router") return `site:${site.id}`;
  if (n.kind === "tunnel" && n.tunnel_id) return `t:${tunKey(n.tunnel_id)}`;
  return n.kind === "mock" || n.kind === "redirect" || n.kind === "static" || n.kind === "tunnel" ? `t:local:${site.id}:${nodeId}` : `in:${site.id}:${nodeId}`;
}

/** Tunnels connected to the edge right now, refreshed every few seconds. */
function useConnectedTunnels(): { linked: Map<string, string>; known: boolean } {
  const [linked, setLinked] = useState<Map<string, string>>(new Map());
  const [known, setKnown] = useState(false);
  useEffect(() => {
    if (!apiEnabled) return;
    let stop = false;
    const pull = () =>
      api
        .get<{ id: string; who: string }[]>("/v1/tunnels")
        .then((l) => !stop && (setLinked(new Map(l.map((t) => [t.id.toLowerCase(), t.who]))), setKnown(true)))
        .catch(() => !stop && setKnown(false));
    void pull();
    const t = setInterval(pull, 5000);
    return () => {
      stop = true;
      clearInterval(t);
    };
  }, []);
  return { linked, known };
}

const tunnelIdRe = /^[a-z0-9._-]{3,64}$/;

function Stat({ label, value, tone }: { label: string; value: string; tone?: string }) {
  return (
    <div className="rounded-xl bg-surface px-3 py-2.5">
      <p className={cn("figure text-[19px]", tone)}>{value}</p>
      <p className="text-[12px] text-muted">{label}</p>
    </div>
  );
}

/** Live numbers per cable for the sites on the map (the edge reports per site). */
function useLiveEdgeStats(siteIds: string[], on: boolean): EdgeStatsMap {
  const [stats, setStats] = useState<EdgeStatsMap>({});
  const key = siteIds.slice(0, 60).join(",");
  useEffect(() => {
    if (!on || !apiEnabled || !key) return;
    let stop = false;
    const ids = key.split(",");
    const pull = () =>
      Promise.all(
        ids.map((id) =>
          api
            .get<EdgeStatsMap[string]>(`/v1/domains/${id}/edges`)
            .then((s) => [id, s] as const)
            .catch(() => [id, {}] as const),
        ),
      ).then((r) => !stop && setStats(Object.fromEntries(r)));
    void pull();
    const t = setInterval(pull, 2500);
    return () => {
      stop = true;
      clearInterval(t);
    };
  }, [key, on]);
  return stats;
}

function Inner() {
  const { state: edgeState, loaded } = useEdgeState();
  const params = useSearchParams();
  const { fitView, getNode, getNodes, getViewport, screenToFlowPosition } = useReactFlow<TopoNode, TopoEdge>();
  const live = useTopoMotion((s) => s.live);
  const toggleLive = useTopoMotion((s) => s.toggle);

  const firstSite = params.get("site");
  const [pending, setPending] = useState<Record<string, ApiDomain>>({});
  const [log, setLog] = useState<string[]>([]);
  const [positions, setPositions] = useState<Record<string, { x: number; y: number }>>({});
  const [dims, setDims] = useState<Record<string, { width: number; height: number }>>({});
  const [q, setQ] = useState("");
  const [tagPick, setTag] = useState<string | null>(null);
  const [focus, setFocus] = useState<string | null>(firstSite ? `site:${firstSite}` : null);
  const [selected, setSelected] = useState<Selected>(firstSite ? { kind: "site", id: firstSite, at: `site:${firstSite}` } : null);
  const [history, setHistory] = useState(params.get("history") === "1");
  const [preview, setPreview] = useState<Preview | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [problems, setProblems] = useState<string[]>([]);
  const [showLog, setShowLog] = useState(false);
  const [busy, setBusy] = useState(false);
  const [full, setFull] = useState(false);
  const [box, setBox] = useState({ w: 1000, h: 600 });
  const [drafts, setDrafts] = useState<Draft[]>([]);
  // The layout as last saved; positions and loose steps differ from it until Save.
  const [saved, setSaved] = useState<TopoLayout>({ positions: {}, drafts: [] });
  const [menu, setMenu] = useState<Menu | null>(null);
  // Where the popup sits for the item it belongs to: fitted on screen when it opens, or where
  // it was dragged (manual), which then sticks.
  const [popupAt, setPopupAt] = useState<{ key: string; pos: { x: number; y: number }; manual: boolean; h?: number } | null>(null);
  // Sites and destinations put on the map (canvas ids). null until the layout and the edge are
  // both known; a layout from before this existed then places everything there is.
  const [placed, setPlaced] = useState<string[] | null>(null);
  const [layoutReady, setLayoutReady] = useState(false);
  // Notes, groups and saved routes live in the layout too.
  const [notes, setNotes] = useState<TopoNote[]>([]);
  const [groups, setGroups] = useState<TopoGroup[]>([]);
  // Group blocks: named boxes holding steps, folded or not (only how the map looks).
  const [blocks, setBlocks] = useState<TopoBlock[]>([]);
  const [templates, setTemplates] = useState<RouteTemplate[]>([]);
  // A request's path being shown (from Requests, a cable, or a test request), played cable by cable.
  const [trail, setTrail] = useState<{ trail: Trail; title: string } | null>(null);
  // Destinations pretended down, to see where traffic would go.
  const [whatIf, setWhatIf] = useState<Set<string>>(new Set());
  // Probes run from the map: the answer shows on the destination for a while.
  const [probes, setProbes] = useState<Record<string, { ok: boolean; text: string }>>({});
  const [infra, setInfra] = useState(false);
  const [miniMap, setMiniMap] = useState(false);
  const [snap, setSnap] = useState(false);
  // A site's route copied, to paste into another.
  const [clip, setClip] = useState<{ from: string; routes: ApiDomain["routes"] } | null>(null);
  // Replaying the last hour: the minute shown, or null for live.
  const [replay, setReplay] = useState<{ data: Traffic; at: number } | null>(null);
  const [exportOpen, setExportOpen] = useState(false);
  // The site whose address and settings are being edited, in a dialog.
  const [editing, setEditing] = useState<string | null>(null);
  const canvas = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let stop = false;
    loadLayout()
      .then((l) => {
        if (stop) return;
        setSaved(l);
        setPositions(l.positions);
        setDrafts(l.drafts);
        setPlaced(l.placed ?? null);
        setNotes(l.notes ?? []);
        setGroups(l.groups ?? []);
        setBlocks(l.blocks ?? []);
        setTemplates(l.templates ?? []);
      })
      .catch(() => {})
      .finally(() => !stop && setLayoutReady(true));
    return () => {
      stop = true;
    };
  }, []);

  // What the canvas draws: a snapshot being looked at, or the edge with unapplied edits on top.
  // While replaying, every site's numbers are those of the minute picked on the slider.
  const state = useMemo(() => {
    const base = preview ? preview.snapshot.state : { sites: edgeState.sites.map((s) => pending[s.id] ?? s), services: edgeState.services };
    if (!replay || preview) return base;
    return {
      ...base,
      sites: base.sites.map((s) => {
        const h = replay.data.sites[s.id];
        return { ...s, stats: { p95_ms: 0, rps: h?.rps[replay.at] ?? 0, error_pct: h?.error_pct[replay.at] ?? 0 } };
      }),
    };
  }, [preview, edgeState, pending, replay]);
  // Tunnels on the map: connected ones, plus tunnels put there before any site used them.
  const connected = useConnectedTunnels();
  const tunnelDrafts = useMemo(() => drafts.filter((d) => d.kind === "tunnel" && d.props.tunnel_id), [drafts]);
  const stepDrafts = useMemo(() => drafts.filter((d) => d.kind !== "tunnel"), [drafts]);
  const tunnels = useMemo(
    () => ({ linked: connected.linked, known: connected.known, extra: tunnelDrafts.map((d) => d.props.tunnel_id!.toLowerCase()) }),
    [connected, tunnelDrafts],
  );
  const { targets, links } = useMemo(() => analyse(state, tunnels), [state, tunnels]);
  const readOnly = !!preview;
  const liveEdgeStats = useLiveEdgeStats(
    useMemo(() => state.sites.map((s) => s.id), [state.sites]),
    !preview && !replay,
  );
  // Replaying: the cables' numbers of the minute picked, from the same hour of history.
  const edgeStats = useMemo<EdgeStatsMap>(() => {
    if (!replay) return liveEdgeStats;
    const out: EdgeStatsMap = {};
    for (const [site, es] of Object.entries(replay.data.edges))
      out[site] = Object.fromEntries(Object.entries(es).map(([e, h]) => [e, { rps: h.rps[replay.at] ?? 0, error_pct: h.error_pct[replay.at] ?? 0, p95_ms: 0 }]));
    return out;
  }, [replay, liveEdgeStats]);

  const flash = useCallback((m: string) => {
    setToast(m);
    setTimeout(() => setToast(null), 3200);
  }, []);

  // Opened from a request ("Show on map"): light the path that request took.
  const rayParam = params.get("ray");
  useEffect(() => {
    if (!rayParam || !apiEnabled) return;
    let stop = false;
    api
      .get<{ domain_id: string; edges?: string[]; method: string; path: string; status: number }>(`/v1/requests/${encodeURIComponent(rayParam)}`)
      .then((r) => !stop && setTrail({ trail: { site: r.domain_id, edges: r.edges ?? [], upto: 0 }, title: `${r.method} ${r.path} · ${r.status}` }))
      .catch((e: ApiError) => !stop && flash(e.message));
    return () => {
      stop = true;
    };
  }, [rayParam, flash]);

  // A path plays out one cable at a time, like a packet crossing a network.
  useEffect(() => {
    if (!trail) return;
    const t = trail.trail;
    if ((t.upto ?? t.edges.length) >= t.edges.length) return;
    const id = setTimeout(() => setTrail((cur) => (cur ? { ...cur, trail: { ...cur.trail, upto: (cur.trail.upto ?? 0) + 1 } } : cur)), 420);
    return () => clearTimeout(id);
  }, [trail]);

  // A layout from before the list existed (placed is null): everything there is counts as
  // placed, so an old map looks the same. The first add or remove writes the list down.
  const everything = useMemo(() => [...state.sites.map((s) => `site:${s.id}`), ...[...targets.keys()].map((k) => `t:${k}`)], [state.sites, targets]);
  const onMapIds = placed ?? everything;
  // Write that list down once, as soon as the map and the edge are both loaded: from then on,
  // sites and services added elsewhere stay off the map until someone adds them here.
  useEffect(() => {
    if (!layoutReady || !loaded || placed !== null || preview) return;
    const all = everything;
    let stop = false;
    void saveLayout({ ...saved, placed: all })
      .catch(() => "browser" as const)
      .then(() => {
        if (stop) return;
        setPlaced(all);
        setSaved((s) => ({ ...s, placed: all }));
      });
    return () => {
      stop = true;
    };
  }, [layoutReady, loaded, placed, preview, everything, saved]);

  // What is on the map: placed sites, and placed destinations plus any a placed site sends to,
  // so no cable ever ends in nothing. A history preview shows the whole snapshot.
  const onMap = useMemo(() => {
    if (preview || !layoutReady) return { sites: new Set(state.sites.map((s) => s.id)), targets: new Set(targets.keys()) };
    const p = new Set(onMapIds);
    const sites = new Set(state.sites.filter((s) => p.has(`site:${s.id}`)).map((s) => s.id));
    const tg = new Set([...targets.keys()].filter((k) => p.has(`t:${k}`)));
    for (const l of links) if (sites.has(l.site)) tg.add(l.target);
    // A cable drawn to a destination keeps it on the map even when a switched-off step means
    // nothing reaches it now: a cable never ends in nothing, and never vanishes with the switch.
    for (const s of state.sites) if (sites.has(s.id)) for (const key of cabledTargets(s)) if (targets.has(key)) tg.add(key);
    return { sites, targets: tg };
  }, [preview, layoutReady, onMapIds, state.sites, targets, links]);
  // Not on the map: offered under "Add to map" in the right-click menu.
  const offMap = useMemo(
    () => ({
      sites: state.sites.filter((s) => !onMap.sites.has(s.id)),
      targets: [...targets.values()].filter((t) => !onMap.targets.has(t.key) && (t.kind === "service" || t.kind === "address" || t.kind === "tunnel")),
    }),
    [state.sites, targets, onMap],
  );
  /**
   * Where a site or destination put on the map can go, near where it was asked for, without
   * sitting on anything: what is on the map stays where it is, and the newcomer moves. A site
   * brings its steps to the right of it, so it needs a free band to the right, not just a card.
   */
  const clearSpot = (canvasId: string, at: { x: number; y: number }) => {
    const isSite = canvasId.startsWith("site:");
    const need = isSite ? { w: 1_000_000, h: SITE_H + 120 } : { w: 236, h: 64 };
    const others = getNodes()
      .filter((n) => n.id !== canvasId && !["frame", "block", "popup", "note"].includes(n.type ?? "") && !n.hidden)
      .map((n) => ({ x: n.position.x, y: n.position.y, w: n.measured?.width ?? 180, h: n.measured?.height ?? 60 }));
    const q = { ...at };
    for (let i = 0; i < 300; i++) {
      const hit = others.find((r) => q.x < r.x + r.w + 16 && q.x + need.w + 16 > r.x && q.y < r.y + r.h + 16 && q.y + need.h + 16 > r.y);
      if (!hit) break;
      q.y = hit.y + hit.h + 16;
    }
    return q;
  };
  const place = (canvasId: string, at?: { x: number; y: number }) => {
    setPlaced((p) => {
      const now = p ?? everything;
      return now.includes(canvasId) ? now : [...now, canvasId];
    });
    if (at) setPositions((ps) => ({ ...ps, [canvasId]: clearSpot(canvasId, at) }));
  };
  const unplace = (canvasId: string) => setPlaced((p) => (p ?? everything).filter((x) => x !== canvasId));

  // Search and tag filter: matching sites show all their cables; matching services show who uses them.
  // The tags of the services, the most used first (they lead the row of buttons).
  const tags = useMemo(() => {
    const count = new Map<string, number>();
    for (const s of state.services) for (const t of s.tags ?? []) count.set(t, (count.get(t) ?? 0) + 1);
    return [...count].map(([name, n]) => ({ name, count: n })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  }, [state.services]);
  // A tag nobody has any more (its last service was deleted) is no filter.
  const tag = tagPick && tags.some((t) => t.name === tagPick) ? tagPick : null;
  const { visibleSites, visibleTargets } = useMemo(() => filterMap(state, targets, links, onMap, q, tag), [state, targets, links, onMap, q, tag]);

  // The status strip: traffic and errors across the sites on the map, and how many destinations are up.
  const totals = useMemo(() => {
    const ss = state.sites.filter((s) => onMap.sites.has(s.id));
    const rps = ss.reduce((a, s) => a + (s.stats?.rps ?? 0), 0);
    const err = rps ? ss.reduce((a, s) => a + (s.stats?.rps ?? 0) * (s.stats?.error_pct ?? 0), 0) / rps : 0;
    const ts = [...targets.values()].filter((t) => onMap.targets.has(t.key) && (t.kind === "service" || t.kind === "address" || t.kind === "tunnel"));
    const down = ts.filter((t) => t.health === "down" || whatIf.has(t.key)).length;
    return { rps, err, all: ts.length, up: ts.filter((t) => t.health === "healthy" && !whatIf.has(t.key)).length, down };
  }, [state.sites, targets, onMap, whatIf]);

  const changed = useMemo(() => (preview ? new Map(preview.changes.map((c) => [`${c.kind}:${c.id}`, c.op] as const)) : undefined), [preview]);
  const everySite = useMemo(() => new Set(state.sites.map((s) => s.id)), [state.sites]);
  const selectedNode = (selected?.kind === "step" || selected?.kind === "draft") && typeof selected.at === "string" ? selected.at : undefined;
  const { nodes, edges } = useMemo(
    () =>
      layout(state, {
        expanded: everySite,
        visibleSites,
        visibleTargets,
        focus,
        positions,
        changed,
        pending: new Set(Object.keys(pending)),
        readOnly,
        selected: selectedNode,
        edgeStats: preview ? undefined : edgeStats,
        measured: dims,
        drafts: preview ? [] : stepDrafts,
        tunnels: preview ? undefined : tunnels,
        trail: trail?.trail ?? null,
        whatIf,
        infra,
        order: preview ? undefined : onMapIds,
      }),
    [state, everySite, visibleSites, visibleTargets, focus, positions, changed, pending, readOnly, selectedNode, edgeStats, preview, dims, stepDrafts, tunnels, trail, whatIf, infra, onMapIds],
  );

  // On top of the routes: probe results on destinations, notes, and frames around groups.
  const mapNodes = useMemo(() => {
    const ns: TopoNode[] = nodes.map((n) => (n.type === "target" && probes[n.data.target!.key] ? { ...n, data: { ...n.data, probe: probes[n.data.target!.key] } } : n));
    if (preview) return ns;
    for (const note of notes) {
      const id = `note:${note.id}`;
      // measured: what React Flow measured last time, or it hides the node while measuring again
      ns.push({ id, type: "note", position: positions[id] ?? { x: -260, y: -180 }, measured: dims[id], dragHandle: ".note-drag", data: { role: "note", label: note.text, noteId: note.id, readOnly, dim: !!trail } });
    }
    const frames: TopoNode[] = [];
    for (const g of groups) {
      const members = ns.filter((n) => g.members.includes(n.id));
      if (!members.length) continue;
      const box = (n: TopoNode) => ({ x: n.position.x, y: n.position.y, w: n.measured?.width ?? dims[n.id]?.width ?? 240, h: n.measured?.height ?? dims[n.id]?.height ?? 60 });
      const bs = members.map(box);
      const x = Math.min(...bs.map((b) => b.x)) - 22;
      const y = Math.min(...bs.map((b) => b.y)) - 30;
      const w = Math.max(...bs.map((b) => b.x + b.w)) + 22 - x;
      const h = Math.max(...bs.map((b) => b.y + b.h)) + 22 - y;
      frames.push({
        id: `group:${g.id}`,
        type: "frame",
        position: { x, y },
        dragHandle: ".frame-drag",
        selectable: false,
        // under group blocks: a block inside a frame keeps its fold button and corners
        zIndex: -2,
        // Its inside lets the map through: only its top strip, its edges and its name take the pointer.
        style: { width: w, height: h, pointerEvents: "none" },
        measured: { width: w, height: h },
        data: { role: "frame", label: g.name, groupId: g.id, dim: !!trail, readOnly },
      });
    }
    // Group blocks: open, a box behind its steps (the steps stay where they are, wired as
    // they are); folded, one small box in their place, its steps out of sight.
    const boxes: TopoNode[] = [];
    // A block's port steps are drawn as its dots, not as steps of their own.
    const portSteps = new Set(blocks.flatMap((b) => (b.site ? [...portsOf(b).ins, ...portsOf(b).outs].filter((p) => p.node).map((p) => `in:${b.site}:${p.node}`) : [])));
    let shown = [...frames, ...ns].filter((n) => !portSteps.has(n.id));
    for (const b of blocks) {
      const id = `block:${b.id}`;
      const members = ns.filter((n) => b.members.includes(n.id));
      // A block whose steps are all out of view (another tag, another search, a site left off
      // the map) is out of view too: without them it would be an empty box in the wrong place.
      if (b.members.length > 0 && members.length === 0) continue;
      const box = (n: TopoNode) => ({ x: n.position.x, y: n.position.y, w: n.measured?.width ?? dims[n.id]?.width ?? 240, h: n.measured?.height ?? dims[n.id]?.height ?? 60 });
      const bs = members.map(box);
      const near = bs.length ? { x: Math.min(...bs.map((r) => r.x)) - 24, y: Math.min(...bs.map((r) => r.y)) - 52 } : (positions[id] ?? { x: 0, y: 0 });
      const named = (p: TopoPort) => ({ id: p.id, ...(p.name ? { name: p.name } : {}) });
      const ports = { ins: portsOf(b).ins.map(named), outs: portsOf(b).outs.map(named) };
      const inside = members.map((n) => n.data.label ?? "").filter(Boolean);
      const data = { role: "block" as const, label: b.name, blockId: b.id, count: members.length, collapsed: !!b.collapsed, readOnly, dim: !!trail, ports, inside };
      if (b.collapsed) {
        shown = shown.filter((n) => !b.members.includes(n.id));
        boxes.push({ id, type: "block", position: positions[id] ?? near, measured: dims[id], data });
        continue;
      }
      // Around its steps, and as big as it was pulled to by its corners (never smaller than its steps).
      let x0 = near.x;
      let y0 = near.y;
      let x1 = bs.length ? Math.max(...bs.map((r) => r.x + r.w)) + 24 : near.x + 320;
      let y1 = bs.length ? Math.max(...bs.map((r) => r.y + r.h)) + 24 : near.y + 180;
      if (b.w && b.h) {
        const at = positions[id] ?? near;
        x0 = Math.min(x0, at.x);
        y0 = Math.min(y0, at.y);
        x1 = Math.max(x1, at.x + b.w);
        y1 = Math.max(y1, at.y + b.h);
      }
      const w = x1 - x0;
      // Tall enough for its ports, one under the other on each side.
      const h = Math.max(y1 - y0, 62 + (Math.max(ports.ins.length, ports.outs.length) - 1) * 30 + 40);
      boxes.push({ id, type: "block", position: { x: x0, y: y0 }, dragHandle: ".block-drag", selectable: false, zIndex: -1, style: { width: w, height: h }, measured: { width: w, height: h }, data });
    }
    return [...frames, ...boxes.filter((b) => !b.data.collapsed), ...shown.filter((n) => !frames.includes(n)), ...boxes.filter((b) => b.data.collapsed)];
  }, [nodes, probes, preview, notes, positions, readOnly, trail, groups, blocks, dims]);

  // Cables to and from a block's port steps meet the block's dots: outside for the way in
  // from beyond it (and out to beyond it), inside for the steps within. Cables of steps in a
  // folded block start or end at the block; cables between its own steps hide.
  const mapEdges = useMemo(() => {
    const port = new Map<string, { box: string; dir: "in" | "out"; slot: string }>();
    for (const b of blocks) {
      if (!b.site) continue;
      for (const p of portsOf(b).ins) if (p.node) port.set(`in:${b.site}:${p.node}`, { box: `block:${b.id}`, dir: "in", slot: p.id });
      for (const p of portsOf(b).outs) if (p.node) port.set(`in:${b.site}:${p.node}`, { box: `block:${b.id}`, dir: "out", slot: p.id });
    }
    const viaPorts: TopoEdge[] = !port.size
      ? [...edges]
      : edges.map((e) => {
          const s = port.get(e.source);
          const t = port.get(e.target);
          if (!s && !t) return e;
          return {
            ...e,
            reconnectable: false,
            source: s ? s.box : e.source,
            sourceHandle: s ? `${s.dir}:${s.slot}:${s.dir === "in" ? "inner" : "outer"}` : e.sourceHandle,
            target: t ? t.box : e.target,
            targetHandle: t ? `${t.dir}:${t.slot}:${t.dir === "in" ? "outer" : "inner"}` : e.targetHandle,
          };
        });
    // Design cables inside blocks that belong to no site yet (folded: inside the box, hidden).
    const shownIds = new Set(mapNodes.map((n) => n.id));
    for (const b of blocks) {
      if (b.collapsed) continue;
      for (const w of b.wires ?? []) {
        if (!shownIds.has(w.from) || !shownIds.has(w.to)) continue;
        viaPorts.push({
          id: `bw:${b.id}:${w.id}`,
          source: w.from,
          target: w.to,
          sourceHandle: w.fromHandle ?? undefined,
          targetHandle: w.toHandle ?? undefined,
          type: "topo",
          reconnectable: readOnly ? false : "target",
          data: {
            rps: 0,
            err: 0,
            idle: true,
            label: "design",
            hot: selected?.kind === "wire" && selected.block === b.id && selected.wire === w.id,
            blockWire: { block: b.id, wire: w.id },
          },
        });
      }
    }
    const folded = blocks.filter((b) => b.collapsed);
    if (!folded.length) return viaPorts;
    const home = new Map<string, string>();
    for (const b of folded) for (const m of b.members) home.set(m, `block:${b.id}`);
    const out: TopoEdge[] = [];
    for (const raw of viaPorts) {
      // A folded block's inside dots are gone: a cable between one of them and a step inside
      // the block is inside it; one to or from something beyond the block meets the box.
      const isFolded = (end: string) => folded.some((b) => `block:${b.id}` === end);
      let e = raw;
      if (isFolded(e.source) && e.sourceHandle?.endsWith(":inner")) {
        if ((home.get(e.target) ?? e.target) === e.source) continue;
        e = { ...e, sourceHandle: "fold:out" };
      }
      if (isFolded(e.target) && e.targetHandle?.endsWith(":inner")) {
        if ((home.get(e.source) ?? e.source) === e.target) continue;
        e = { ...e, targetHandle: "fold:in" };
      }
      const s = home.get(e.source);
      const t = home.get(e.target);
      if (s && s === t) continue;
      out.push({ ...e, source: s ?? e.source, target: t ?? e.target, sourceHandle: s ? "fold:out" : e.sourceHandle, targetHandle: t ? "fold:in" : e.targetHandle, reconnectable: s || t ? false : e.reconnectable });
    }
    return out;
  }, [edges, blocks, mapNodes, readOnly, selected]);

  // Fit once the edge has answered, and again when the set of things on screen changes.
  const shape = `${state.sites.length}:${q}:${tag}`;
  const fitted = useRef("");
  // Only once every node is measured, or the fit is computed on zero-size boxes.
  const measuredAll = useNodesInitialized() && nodes.length > 0;
  useEffect(() => {
    if (!loaded || !measuredAll || fitted.current === shape) return;
    fitted.current = shape;
    // A beat later, so the sizes React Flow just measured are in its store.
    const id = setTimeout(() => void fitView({ padding: 0.15, maxZoom: 1, duration: 250 }), 120);
    return () => clearTimeout(id);
  }, [loaded, measuredAll, shape, fitView]);

  // The canvas size, for keeping popups on screen.
  useEffect(() => {
    const el = canvas.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setBox({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Fullscreen is the map alone (button or F), and it never outlives this page.
  const toggleFull = useCallback(() => {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void canvas.current?.requestFullscreen();
  }, []);
  useEffect(() => {
    const onChange = () => setFull(!!canvas.current && document.fullscreenElement === canvas.current);
    document.addEventListener("fullscreenchange", onChange);
    return () => {
      document.removeEventListener("fullscreenchange", onChange);
      if (document.fullscreenElement) void document.exitFullscreen();
    };
  }, []);

  /* ---------------- edits ---------------- */

  const siteOf = (id: string) => state.sites.find((s) => s.id === id);

  // Undo and redo: every edit on the map first remembers how things were. Several remembers
  // within a moment (one action touching a site and the layout) count as one step.
  const undoStack = useRef<Snap[]>([]);
  const redoStack = useRef<Snap[]>([]);
  const lastRemember = useRef(0);
  // How many steps back and forward there are, for the buttons (refs are not read while drawing).
  const [stacks, setStacks] = useState({ undo: 0, redo: 0 });
  const bumpHistory = () => setStacks({ undo: undoStack.current.length, redo: redoStack.current.length });
  const current = (): Snap => ({ pending, log, drafts, positions, placed, notes, groups, blocks });
  const restore = (s: Snap) => {
    setPending(s.pending);
    setLog(s.log);
    setDrafts(s.drafts);
    setPositions(s.positions);
    setPlaced(s.placed);
    setNotes(s.notes);
    setGroups(s.groups);
    setBlocks(s.blocks);
    setProblems([]);
  };
  const remember = () => {
    const now = Date.now();
    if (now - lastRemember.current < 80) return;
    lastRemember.current = now;
    undoStack.current = [...undoStack.current.slice(-49), current()];
    redoStack.current = [];
    bumpHistory();
  };
  /**
   * Tidy up: every site, step and destination goes back to where the map puts it by itself, and
   * the boxes of group blocks shrink back around their steps (a size you pulled them to would
   * keep them big and empty). Your notes stay where you put them. Undo brings it all back.
   */
  const tidy = () => {
    remember();
    setPositions((p) => Object.fromEntries(Object.entries(p).filter(([k]) => k.startsWith("note:"))));
    setBlocks((bs) => bs.map((b) => ({ ...b, w: undefined, h: undefined })));
    fitted.current = "";
  };
  const undo = () => {
    const prev = undoStack.current.at(-1);
    if (!prev || readOnly) return;
    undoStack.current = undoStack.current.slice(0, -1);
    redoStack.current = [...redoStack.current, current()];
    restore(prev);
    bumpHistory();
  };
  const redo = () => {
    const next = redoStack.current.at(-1);
    if (!next || readOnly) return;
    redoStack.current = redoStack.current.slice(0, -1);
    undoStack.current = [...undoStack.current, current()];
    restore(next);
    bumpHistory();
  };

  const stage = (next: ApiDomain, what: string) => {
    remember();
    // Replay numbers are a view of the past, never part of what is saved.
    const real = edgeState.sites.find((s) => s.id === next.id);
    setPending((p) => ({ ...p, [next.id]: real ? { ...next, stats: real.stats } : next }));
    // Lines are written with the site's host in front: "*" reads as what it is called.
    setLog((l) => [...l, next.host === ANY_HOST && what.startsWith(ANY_HOST) ? siteName(ANY_HOST) + what.slice(1) : what]);
    setProblems([]);
  };

  const editSite = (id: string) => {
    // The dialog is not part of the map: in fullscreen it would open out of sight.
    if (document.fullscreenElement) void document.exitFullscreen();
    setEditing(id);
  };

  /** "Other sites" goes on the edge at once, like any new site, and onto the map where asked. */
  const addRest = async (at: { x: number; y: number }) => {
    try {
      const id = await addOtherSites();
      remember();
      place(`site:${id}`, at);
      setSelected({ kind: "site", id, at: `site:${id}` });
      setFocus(`site:${id}`);
    } catch (e) {
      flash((e as ApiError).message);
    }
  };

  /* Notes, groups, copy and paste, templates: all part of the layout, saved with it. */
  const addNote = (at: { x: number; y: number }) => {
    remember();
    const id = uidShort();
    setNotes((ns) => [...ns, { id, text: "" }]);
    setPositions((p) => ({ ...p, [`note:${id}`]: at }));
  };
  const deleteNote = (id: string) => {
    remember();
    setNotes((ns) => ns.filter((n) => n.id !== id));
  };
  const joinGroup = (canvasId: string, groupId: string | null, name?: string) => {
    remember();
    setGroups((gs) => {
      const out = gs.map((g) => ({ ...g, members: g.members.filter((m) => m !== canvasId) }));
      if (groupId) return out.map((g) => (g.id === groupId ? { ...g, members: [...g.members, canvasId] } : g)).filter((g) => g.members.length);
      if (name?.trim()) return [...out, { id: uidShort(), name: name.trim(), members: [canvasId] }].filter((g) => g.members.length);
      return out.filter((g) => g.members.length);
    });
  };
  const renameGroup = (id: string, name: string) => {
    if (!name.trim()) return;
    remember();
    setGroups((gs) => gs.map((g) => (g.id === id ? { ...g, name: name.trim() } : g)));
  };
  const ungroup = (id: string) => {
    remember();
    setGroups((gs) => gs.filter((g) => g.id !== id));
  };
  const copyRoute = (siteId: string) => {
    const s = siteOf(siteId);
    if (!s) return;
    setClip({ from: siteName(s.host), routes: JSON.parse(JSON.stringify(s.routes)) });
    flash(`Copied the route of ${siteName(s.host)}. Right-click another site to paste it.`);
  };
  const pasteRoute = (siteId: string, routes: ApiDomain["routes"], from: string) => {
    const s = siteOf(siteId);
    if (!s) return;
    stage({ ...s, routes: s.host === ANY_HOST ? withoutHTTPS(routes) : JSON.parse(JSON.stringify(routes)) }, `${s.host}: route from ${from}`);
  };
  const saveTemplate = (siteId: string, name: string) => {
    const s = siteOf(siteId);
    if (!s || !name.trim()) return;
    setTemplates((ts) => [...ts.filter((t) => t.name !== name.trim()), { id: uidShort(), name: name.trim(), routes: JSON.parse(JSON.stringify(s.routes)) }]);
    flash(`Saved "${name.trim()}". Right-click any site to apply it; Save keeps it.`);
  };

  /** Ask the edge to call a destination now; the answer shows on it for half a minute. */
  const probe = async (t: Target) => {
    const svc = t.serviceId ? state.services.find((s) => s.id === t.serviceId) : undefined;
    const url = svc?.url ?? t.address;
    if (!url) return;
    setProbes((p) => ({ ...p, [t.key]: { ok: true, text: "Probing…" } }));
    try {
      const r = await api.post<{ ok: boolean; status: number; ms: number; error?: string; self?: boolean }>("/v1/services/test", {
        url,
        health_path: svc?.health_path || "/",
        timeout_s: svc?.timeout_s || 3,
        skip_tls_verify: svc?.skip_tls_verify ?? false,
      });
      const text = r.self ? "this is the edge itself" : r.status ? `${r.status} in ${r.ms} ms` : (r.error ?? "no answer").replace(/^.*: /, "");
      setProbes((p) => ({ ...p, [t.key]: { ok: r.ok, text } }));
    } catch (e) {
      setProbes((p) => ({ ...p, [t.key]: { ok: false, text: (e as ApiError).message } }));
    }
    setTimeout(() => setProbes((p) => Object.fromEntries(Object.entries(p).filter(([k]) => k !== t.key))), 30000);
  };

  const toggleWhatIf = (key: string) =>
    setWhatIf((w) => {
      const n = new Set(w);
      if (n.has(key)) n.delete(key);
      else n.add(key);
      return n;
    });

  /** Show a path on the map, played cable by cable. */
  const showTrail = (t: Trail, title: string) => setTrail({ trail: { ...t, upto: 0 }, title });

  const startReplay = async () => {
    try {
      const data = await api.get<Traffic>("/v1/history/traffic");
      setReplay({ data, at: data.minutes.length - 1 });
      setSelected(null);
    } catch (e) {
      flash((e as ApiError).message);
    }
  };

  const exportMap = async (kind: "svg" | "png") => {
    setExportOpen(false);
    const viewport = canvas.current?.querySelector<HTMLElement>(".react-flow__viewport");
    if (!viewport) return;
    try {
      const svg = await mapSvg(viewport, getNodes());
      const name = `ayana-topology-${new Date().toISOString().slice(0, 10)}`;
      if (kind === "svg") downloadSvg(svg, `${name}.svg`);
      else await downloadPng(svg, `${name}.png`);
    } catch (e) {
      flash((e as Error).message);
    }
  };

  const link = (siteId: string, key: string) => {
    const site = siteOf(siteId);
    const t = targets.get(key);
    if (!site || !t) return;
    const res = connect(site, t);
    if ("error" in res) return flash(res.error);
    stage(res.site, `${site.host} → ${t.label}`);
  };

  /**
   * A tunnel by id: an existing one is picked, a new one is put on the map (kept in the layout
   * until a site uses it). With a site, that site is connected to it, no header needed.
   */
  const pickTunnel = (rawId: string, siteId?: string, at?: { x: number; y: number }) => {
    const id = rawId.trim().toLowerCase();
    if (!tunnelIdRe.test(id)) return flash("Tunnel ids are 3 to 64 lowercase letters, digits, dots, dashes or underscores, like tun_budi.");
    const key = tunKey(id);
    const isNew = !targets.has(key);
    remember();
    if (isNew) {
      const dr: Draft = { id: `draft-${uidShort()}`, kind: "tunnel", props: { tunnel_id: id }, outs: [] };
      setDrafts((ds) => [...ds, dr]);
      if (at) setPositions((p) => ({ ...p, [`t:${key}`]: at }));
    }
    // Picked or made here: it goes on the map (where the menu was, unless it had a place already).
    if (!onMap.targets.has(key)) place(`t:${key}`, positions[`t:${key}`] ? undefined : at);
    const site = siteId ? siteOf(siteId) : undefined;
    if (site) {
      const res = connect(site, targets.get(key) ?? { key, kind: "tunnel", label: id, sub: "", health: "unknown", tunnelId: id, tags: [] });
      if ("error" in res) return flash(res.error);
      stage(res.site, `${site.host} → tunnel ${id}`);
    }
    setHistory(false);
    setSelected({ kind: "target", key, at: `t:${key}` });
    setFocus(`t:${key}`);
  };

  /** Take a tunnel off the map: only one no site uses; it was never on the edge. */
  const forgetTunnel = (key: string) => {
    if (links.some((l) => l.target === key)) return flash("Sites still send traffic to this tunnel. Remove their cables first.");
    remember();
    setDrafts((ds) => ds.filter((d) => !(d.kind === "tunnel" && d.props.tunnel_id && tunKey(d.props.tunnel_id) === key)));
    unplace(`t:${key}`);
    setSelected(null);
    setFocus(null);
  };

  const unlink = (siteId: string, key: string) => {
    const site = siteOf(siteId);
    const t = targets.get(key);
    if (!site) return;
    stage(disconnect(site, key), `${site.host} ✕ ${t?.label ?? key}`);
  };

  /** Where a cable dropped on the map leads: a step of one site, a loose step, or a shared target. */
  const destOf = (target: string): { site?: string; draft?: Draft; to: { nodeId: string } | { target: Target } } | null => {
    if (target.startsWith("draft:")) {
      const dr = drafts.find((x) => x.id === target.slice(6));
      return dr ? { draft: dr, to: { nodeId: dr.id } } : null;
    }
    const local = target.startsWith("in:") || target.startsWith("t:local:") ? routeEnd(target, state.sites) : null;
    if (local) return { site: local.site, to: { nodeId: local.node } };
    if (!target.startsWith("t:")) return null;
    const t = targets.get(target.slice(2));
    if (!t) return null;
    return { to: { target: t } };
  };

  /** A loose step joins a site once its cable is accepted, and keeps its place on the map. */
  const joined = (dr: Draft, site: ApiDomain, nodeId: string) => {
    const here = positions[`draft:${dr.id}`];
    const keyNow = canvasIdOf(site, nodeId);
    setPositions((p) => {
      const n = { ...p };
      delete n[`draft:${dr.id}`];
      if (here) n[keyNow] = here;
      return n;
    });
    setDrafts((ds) => ds.filter((x) => x.id !== dr.id));
    // It stays in the group block (and the group) it was in, under its new name on the map.
    const was = `draft:${dr.id}`;
    const swap = (ms: string[]) => ms.map((m) => (m === was ? keyNow : m));
    setBlocks((bs) =>
      bs.some((b) => b.members.includes(was) || b.wires?.some((w) => w.from === was || w.to === was))
        ? bs.map((b) => ({ ...b, members: swap(b.members), wires: b.wires?.map((w) => ({ ...w, from: w.from === was ? keyNow : w.from, to: w.to === was ? keyNow : w.to })) }))
        : bs,
    );
    setGroups((gs) => (gs.some((g) => g.members.includes(was)) ? gs.map((g) => ({ ...g, members: swap(g.members) })) : gs));
  };

  /**
   * A cable to or from a group block's port. Each port is a port step in one site's routes
   * (made when its first cable is drawn): its dot outside takes cables from beyond the block
   * (way in) or sends them on (way out), its dot inside sends to the steps within (way in) or
   * takes them (way out). A cable from a port's dot replaces the one it had, like any step's.
   */
  // undefined: not a cable to or from a port; true: made; false: refused (said why).
  const wirePort = (c: Connection, bs: TopoBlock[] = blocks): boolean | undefined => {
    const end = (canvas: string, handle?: string | null) => {
      if (!canvas.startsWith("block:") || !handle) return null;
      const b = bs.find((x) => `block:${x.id}` === canvas);
      const [dir, slot] = handle.split(":");
      return b && (dir === "in" || dir === "out") ? { b, dir: dir as "in" | "out", slot } : null;
    };
    const s = end(c.source!, c.sourceHandle);
    const t = end(c.target!, c.targetHandle);
    if (!s && !t) return undefined;
    if (s && t && s.b.id === t.b.id) return void flash("A block's way in and way out meet through the steps inside it."), false;
    // The one site whose routes the cable is part of.
    const other = s ? c.target! : c.source!;
    const otherSite = other.startsWith("in:") || other.startsWith("site:") || other.startsWith("t:local:") ? routeEnd(other, state.sites)?.site : undefined;
    const known = [s?.b.site, t?.b.site].filter(Boolean) as string[];
    const firstMember = (b: TopoBlock) => b.members.find((m) => m.startsWith("in:"))?.split(":")[1];
    const siteId = otherSite ?? known[0] ?? (s && firstMember(s.b)) ?? (t && firstMember(t.b));
    // Nothing tells which site yet (loose steps inside, no cable from outside): a design cable,
    // kept with the block until it is cabled to a site.
    if (!siteId) return designWire(c, (s ?? t)!.b), true;
    if ([...known, otherSite].some((x) => x && x !== siteId)) return void flash("A block's ports belong to one site. Cable steps of that site to it."), false;
    let site = siteOf(siteId);
    if (!site) return false;
    // The port steps the cable needs, made when missing.
    const made: { b: TopoBlock; dir: "in" | "out"; slot: string; node: string }[] = [];
    const nodeOf = (p: { b: TopoBlock; dir: "in" | "out"; slot: string }) => {
      const now = made.find((m) => m.b.id === p.b.id && m.dir === p.dir && m.slot === p.slot);
      if (now) return now.node;
      const have = (p.dir === "in" ? portsOf(p.b).ins : portsOf(p.b).outs).find((x) => x.id === p.slot)?.node;
      if (have && site!.routes.nodes.some((n) => n.id === have)) return have;
      const r = addPort(site!);
      site = r.site;
      made.push({ ...p, node: r.nodeId });
      return r.nodeId;
    };
    // A loose step on the other end joins the site (and stays in the block it is in).
    const adopted: { dr: Draft; nodeId: string }[] = [];
    const stepOf = (canvas: string): string | undefined => {
      if (!canvas.startsWith("draft:")) return routeEnd(canvas, state.sites)?.node;
      const dr = drafts.find((x) => x.id === canvas.slice(6));
      if (!dr) return undefined;
      const already = adopted.find((a) => a.dr.id === dr.id);
      if (already) return already.nodeId;
      const a = adoptDraft(site!, dr, targets);
      site = a.site;
      adopted.push({ dr, nodeId: a.nodeId });
      return a.nodeId;
    };
    // One end of a cable as the routes know it: a port step, a step (a loose one joins), a target.
    const fromOf = (canvas: string, handle?: string | null) => {
      const p = end(canvas, handle);
      return p ? nodeOf(p) : stepOf(canvas);
    };
    const toOf = (canvas: string, handle?: string | null): { nodeId: string } | { target: Target } | undefined => {
      const p = end(canvas, handle);
      if (p) return { nodeId: nodeOf(p) };
      if (canvas.startsWith("draft:")) {
        const id = stepOf(canvas);
        return id ? { nodeId: id } : undefined;
      }
      const d = destOf(canvas);
      return d && (!d.site || d.site === siteId) ? d.to : undefined;
    };
    // The design cables drawn in these blocks while they had no site become real cables now.
    const involved = [s?.b, t?.b].filter((b): b is TopoBlock => !!b);
    for (const b of involved)
      for (const w of b.wires ?? []) {
        const f = fromOf(w.from, w.fromHandle);
        const to = toOf(w.to, w.toHandle);
        if (!f || !to) continue;
        const r = wire(site!, f, to, w.from.startsWith("block:") ? null : w.fromHandle);
        if (!("error" in r)) site = r.site;
      }
    const from = fromOf(c.source!, c.sourceHandle);
    if (!from) return false;
    const to = toOf(c.target!, c.targetHandle);
    if (!to) return void flash("A block's ports belong to one site. Cable steps of that site to it."), false;
    const res = wire(site, from, to, s ? null : c.sourceHandle);
    if ("error" in res) return void flash(res.error), false;
    remember();
    for (const a of adopted) joined(a.dr, res.site, a.nodeId);
    setBlocks((bs) =>
      bs.map((b) => {
        if (!involved.some((x) => x.id === b.id)) return b;
        const mine = made.filter((m) => m.b.id === b.id);
        const fill = (ps: TopoPort[], dir: "in" | "out") => ps.map((p) => ({ ...p, node: mine.find((m) => m.dir === dir && m.slot === p.id)?.node ?? p.node }));
        return { ...b, site: siteId, ins: fill(portsOf(b).ins, "in"), outs: fill(portsOf(b).outs, "out"), wires: undefined };
      }),
    );
    stage(res.site, `${res.site.host}: cable through ${(s ?? t)!.b.name}`);
    return true;
  };

  /**
   * A cable inside a block that belongs to no site yet: between its ports and its loose steps.
   * Kept with the block as a design (it carries nothing) until the block is cabled to a site.
   * Like a real cable, a new one from the same dot of a one-way step replaces the old one.
   */
  const designWire = (c: Connection, b: TopoBlock) => {
    const from = c.source!;
    const dr = from.startsWith("draft:") ? drafts.find((x) => x.id === from.slice(6)) : undefined;
    const many = !!dr && manyOut(dr.kind);
    remember();
    setBlocks((bs) =>
      bs.map((x) =>
        x.id !== b.id
          ? x
          : {
              ...x,
              wires: [
                ...(x.wires ?? []).filter((w) => many || !(w.from === from && (w.fromHandle ?? null) === (c.sourceHandle ?? null))),
                { id: uidShort(), from, to: c.target!, fromHandle: c.sourceHandle ?? null, toHandle: c.targetHandle ?? null },
              ],
            },
      ),
    );
  };

  /**
   * A cable drawn on the map: from a site, one of its steps or a loose step, to a step or a target.
   * True when it was made. `bs`: the group blocks as they are (one cable moved out of them).
   */
  const onConnect = (c: Connection, bs: TopoBlock[] = blocks): boolean => {
    if (!c.source || !c.target) return false;
    const viaPort = wirePort(c, bs);
    if (viaPort !== undefined) return viaPort;
    const dest = destOf(c.target);
    if (!dest) return false;

    // Out of a loose step: only to shared services and addresses, kept until the step joins a site.
    if (c.source.startsWith("draft:")) {
      const dr = drafts.find((x) => x.id === c.source!.slice(6));
      if (!dr) return false;
      // Two loose steps in the same group block: a design cable, kept with the block.
      const box = bs.find((b) => b.members.includes(c.source!));
      if (box && c.target.startsWith("draft:") && box.members.includes(c.target)) return designWire(c, box), true;
      if (!("target" in dest.to) || (dest.to.target.kind !== "service" && dest.to.target.kind !== "address" && dest.to.target.kind !== "tunnel"))
        return flash("A loose step can send to a service, an address or a tunnel. Connect a site to it first to wire it to other steps."), false;
      const key = dest.to.target.key;
      remember();
      if (!manyOut(dr.kind) && dr.outs.length) setDrafts((ds) => ds.map((x) => (x.id === dr.id ? { ...x, outs: [key] } : x)));
      else if (!dr.outs.includes(key)) setDrafts((ds) => ds.map((x) => (x.id === dr.id ? { ...x, outs: [...x.outs, key] } : x)));
      return true;
    }

    const from = routeEnd(c.source, state.sites);
    const site = from && siteOf(from.site);
    if (!from || !site) return false;
    if (dest.site && dest.site !== from.site) return flash("Steps belong to one site. Connect to a shared service instead."), false;
    // A copy or a match further along has two handles: which one the cable was drawn from.
    const handle = (c.sourceHandle as WayHandle | null) ?? null;
    if (dest.draft) {
      const a = adoptDraft(site, dest.draft, targets);
      const res = wire(a.site, from.node, { nodeId: a.nodeId }, handle);
      if ("error" in res) return flash(res.error), false; // the step stays loose
      joined(dest.draft, res.site, a.nodeId);
      stage(res.site, `${site.host}: connected ${stepWord[dest.draft.kind]}`);
      return true;
    }
    const res = wire(site, from.node, dest.to, handle);
    if ("error" in res) return flash(res.error), false;
    stage(res.site, "target" in dest.to ? `${site.host} → ${dest.to.target.label}` : `${site.host}: new cable`);
    return true;
  };

  /** A cable kept with a group block (it belongs to no site yet) taken away. */
  const dropBlockWire = (block: string, wire: string) =>
    setBlocks((bs) => bs.map((b) => (b.id === block ? { ...b, wires: (b.wires ?? []).filter((x) => x.id !== wire) } : b)));

  /**
   * The far end of a cable kept with a group block dragged onto something else. Inside the same
   * block it just goes there; beyond it, it is drawn again from the same dot (and so may join a
   * site), and the old one goes only when the new one was made.
   */
  const moveBlockWire = (bw: { block: string; wire: string }, c: Connection) => {
    const b = blocks.find((x) => x.id === bw.block);
    const w = b?.wires?.find((x) => x.id === bw.wire);
    if (!b || !w || !c.target) return;
    const toHandle = c.targetHandle ?? null;
    if (c.target === w.to && toHandle === (w.toHandle ?? null)) return;
    if (c.target === w.from) return;
    if (b.members.includes(c.target) || c.target === `block:${b.id}`) {
      remember();
      setBlocks((bs) => bs.map((x) => (x.id !== b.id ? x : { ...x, wires: (x.wires ?? []).map((y) => (y.id === w.id ? { ...y, to: c.target!, toHandle } : y)) })));
      return;
    }
    const without = blocks.map((x) => (x.id === b.id ? { ...x, wires: (x.wires ?? []).filter((y) => y.id !== w.id) } : x));
    if (onConnect({ source: w.from, sourceHandle: w.fromHandle ?? null, target: c.target, targetHandle: toHandle }, without)) dropBlockWire(b.id, w.id);
  };

  /** The far end of a cable dragged onto something else: abc-1 → abc-2, or onto a loose step. */
  const onReconnect = (old: Edge, c: Connection) => {
    const d = (old as TopoEdge).data;
    if (d?.blockWire) return moveBlockWire(d.blockWire, c);
    if (!d?.siteId || !d.edgeId || !c.target) return;
    const site = siteOf(d.siteId);
    const dest = destOf(c.target);
    if (!site || !dest) return;
    if (dest.site && dest.site !== site.id) return flash("Steps belong to one site. Connect to a shared service instead.");
    if (dest.draft) {
      const a = adoptDraft(site, dest.draft, targets);
      const res = reroute(a.site, d.edgeId, { nodeId: a.nodeId });
      if ("error" in res) return flash(res.error); // the step stays loose
      joined(dest.draft, res.site, a.nodeId);
      return stage(res.site, `${site.host}: cable moved to ${stepWord[dest.draft.kind]}`);
    }
    const res = reroute(site, d.edgeId, dest.to);
    if ("error" in res) return flash(res.error);
    stage(res.site, "target" in dest.to ? `${site.host}: cable moved to ${dest.to.target.label}` : `${site.host}: cable moved`);
  };

  /** A new step goes on the map, loose: it connects to nothing until you draw a cable to it. */
  const step = (choice: StepChoice, at?: { x: number; y: number }, near?: string) => {
    remember();
    const dr = newDraft(choice);
    let pos = at;
    if (!pos && near) {
      const n = getNode(near);
      if (n) pos = { x: n.position.x + (n.measured?.width ?? 250) + 70, y: n.position.y + (n.measured?.height ?? 90) + 30 };
    }
    setDrafts((ds) => [...ds, dr]);
    if (pos) setPositions((p) => ({ ...p, [`draft:${dr.id}`]: pos! }));
    setHistory(false);
    setSelected({ kind: "draft", id: dr.id, at: `draft:${dr.id}` });
    setFocus(null);
  };

  /**
   * From a site's own panel: a site-wide check (a rate limit, a firewall, a login…) goes straight
   * in front of its routes, switched on; anything else goes on the map, loose, to be wired.
   */
  const addTo = (site: ApiDomain, choice: StepChoice) => {
    const { kind } = stepChoices[choice];
    if (!isSiteWide(kind)) return step(choice, undefined, `site:${site.id}`);
    const r = addStep(site, choice);
    if ("error" in r) return flash(r.error);
    stage(r.site, `${site.host}: added ${stepWord[kind]} in front of every route`);
    const at = `in:${site.id}:${r.nodeId}`;
    setSelected({ kind: "step", site: site.id, node: r.nodeId, at });
    setFocus(at);
  };

  /** A step dragged on the map and let go over the inside of a condition: it goes in there. */
  const dropInto = (e: MouseEvent | TouchEvent | React.MouseEvent | React.TouchEvent, n: TopoNode) => {
    if (readOnly) return;
    const p = "changedTouches" in e ? e.changedTouches[0] : (e as MouseEvent);
    if (!p) return;
    const under = document.elementsFromPoint(p.clientX, p.clientY);
    const slot = under.map((el) => el.closest<HTMLElement>("[data-cond-drop]")).find((el) => !!el && el.closest(".react-flow__node")?.getAttribute("data-id") !== n.id);
    if (!slot?.dataset.condDrop) {
      // Not on a condition's rule: on an open group block, it goes in the block.
      const box = under.map((el) => el.closest<HTMLElement>("[data-block-drop]")).find((el) => !!el);
      if (box?.dataset.blockDrop && (n.id.startsWith("in:") || n.id.startsWith("draft:") || n.id.startsWith("t:") || n.id.startsWith("site:"))) joinBlock(box.dataset.blockDrop, n.id);
      return;
    }
    const [owner, condId, ruleId] = slot.dataset.condDrop.split("|") as [string, string, string];
    // Where the dragged step lives: a loose step, or a step of a site.
    let from = "";
    let id = "";
    if (n.id.startsWith("draft:")) [from, id] = [n.id, n.id.slice(6)];
    else if (n.id.startsWith("in:")) {
      const [, site, ...rest] = n.id.split(":");
      [from, id] = [`site:${site}`, rest.join(":")];
    } else return;
    insideRef.current?.move(from, id, owner, condId, ruleId);
  };

  /** A block dragged out of a condition and dropped on the map: back on the routes, not connected. */
  const dropOut = (e: React.DragEvent) => {
    const raw = e.dataTransfer.getData(STEP_MIME);
    if (!raw || readOnly) return;
    e.preventDefault();
    const p = JSON.parse(raw) as { owner: string; id: string };
    const at = screenToFlowPosition({ x: e.clientX, y: e.clientY });
    if (p.owner.startsWith("draft:")) {
      // Out of a loose condition: a loose step of its own.
      const dr = drafts.find((x) => x.id === p.owner.slice(6));
      if (!dr) return;
      const fake: ApiDomain = { ...looseSite, routes: { nodes: [draftNode(dr)], edges: [] } };
      const r = detachStep(fake, p.id);
      if (!r) return;
      const out: Draft = { id: `draft-${uidShort()}`, kind: r.node.kind as StepKind, props: propsOf(r.node), outs: [] };
      const left = propsOf(r.site.routes.nodes[0]);
      remember();
      setDrafts((ds) => [...ds.map((d) => (d.id === dr.id ? { ...d, props: left } : d)), out]);
      setPositions((pos) => ({ ...pos, [`draft:${out.id}`]: at }));
      return;
    }
    const siteId = p.owner.slice(5);
    const site = siteOf(siteId);
    if (!site) return;
    const r = takeOut(site, p.id);
    if ("error" in r) return flash(r.error);
    remember();
    setPositions((pos) => ({ ...pos, [`in:${siteId}:${p.id}`]: at }));
    const n = findStep(r.site, p.id)?.node;
    stage(r.site, `${site.host}: ${n ? stepLabel(n) : "a step"} out of the condition`);
  };

  const dropDraft = (id: string) => {
    remember();
    setDrafts((ds) => ds.filter((x) => x.id !== id));
    setPositions((p) => {
      const n = { ...p };
      delete n[`draft:${id}`];
      return n;
    });
  };

  const removeSelected = () => {
    const sel = selected;
    if (!sel || readOnly) return;
    if (sel.kind === "draft") {
      dropDraft(sel.id);
      setSelected(null);
      return;
    }
    const site = sel.kind === "step" || sel.kind === "cable" ? siteOf(sel.site) : undefined;
    if (!site) return;
    if (sel.kind === "step") stage(removeStep(site, sel.node), `${site.host}: removed a step`);
    if (sel.kind === "cable") stage(unwire(site, sel.edge), `${site.host}: removed a cable`);
    setSelected(null);
  };

  // Nodes call back into the page through this store.
  useEffect(() => {
    useTopoActions.setState({
      openSteps: (site) => {
        setHistory(false);
        setSelected({ kind: "site", id: site, at: `site:${site}` });
        setFocus(`site:${site}`);
      },
      // Typing in a note is saved with the layout, like a move; undo restores the text.
      editNote: (id, text) => noteEdit.current?.(id, text),
      switchStep: (site, node, st, passTo) => switchRef.current?.(site, node, st, passTo),
      pickExit: (site, node, edge) => exitRef.current?.(site, node, edge),
      editRule: (owner, cond, op) => insideRef.current?.rule(owner, cond, op),
      editBlock: (id, op) => blockRef.current(id, op),
      editGroup: (id, op) => groupRef.current(id, op.rename),
      openStep: (owner, node, at) => {
        setHistory(false);
        setMenu(null);
        if (owner.startsWith("draft:")) setSelected({ kind: "draft", id: owner.slice(6), at });
        else setSelected({ kind: "step", site: owner.slice(5), node, at });
        setFocus(owner.startsWith("draft:") ? null : at);
      },
      moveInside: (from, id, to, cond, rule, index) => insideRef.current?.move(from, id, to, cond, rule, index),
      addInside: (owner, cond, rule, choice) => insideRef.current?.add(owner, cond, rule, choice),
    });
  }, []);
  type RuleOp = { add: true } | { remove: string } | { move: string; to: number } | { toggle: string };
  const insideRef = useRef<{
    move: (from: string, id: string, to: string, cond: string, rule: string, index?: number) => void;
    add: (owner: string, cond: string, rule: string, choice: StepChoice) => void;
    rule: (owner: string, cond: string, op: RuleOp) => void;
  } | null>(null);
  useEffect(() => {
    // A loose step as a one-step site, so the same edits work on it; and back.
    const asSite = (dr: Draft): ApiDomain => ({ ...looseSite, id: `draft:${dr.id}`, routes: { nodes: [draftNode(dr)], edges: [] } });
    const keep = (dr: Draft, s: ApiDomain) => {
      const n = s.routes.nodes.find((x) => x.id === dr.id);
      if (!n) return;
      setDrafts((ds) => ds.map((d) => (d.id === dr.id ? { ...d, props: propsOf(n) } : d)));
    };
    const draftOf = (owner: string) => (owner.startsWith("draft:") ? drafts.find((d) => d.id === owner.slice(6)) : undefined);
    const siteFor = (owner: string) => (owner.startsWith("site:") ? siteOf(owner.slice(5)) : undefined);

    insideRef.current = {
      // A step into a condition: from a site's routes, a loose step, or another condition.
      move: (from, stepId, to, condId, ruleId, index) => {
        if (readOnly) return;
        const toSite = siteFor(to);
        const toDraft = draftOf(to);
        if (!toSite && !toDraft) return;
        // Within one site, or within one loose condition: one move.
        if (from === to) {
          const base = toSite ?? asSite(toDraft!);
          const r = putInside(base, condId, ruleId, stepId, index);
          if ("error" in r) return flash(r.error);
          if (toSite) stage(r.site, `${toSite.host}: a step into the condition`);
          else {
            remember();
            keep(toDraft!, r.site);
          }
          return;
        }
        if (from.startsWith("site:") && to.startsWith("site:")) return flash("Steps belong to one site. Make a new one inside this condition instead.");
        // Out of where it is now…
        let node: ApiNode | undefined;
        let undoFrom: (() => void) | undefined;
        const fromSite = siteFor(from);
        const fromDraft = draftOf(from);
        if (fromSite) {
          const r = detachStep(fromSite, stepId);
          if (!r) return;
          node = r.node;
          undoFrom = () => stage(r.site, `${fromSite.host}: a step moved into a loose condition`);
        } else if (fromDraft && fromDraft.id === stepId) {
          node = { ...draftNode(fromDraft), id: uidShort() };
          undoFrom = () => setDrafts((ds) => ds.filter((d) => d.id !== fromDraft.id));
        } else if (fromDraft) {
          const r = detachStep(asSite(fromDraft), stepId);
          if (!r) return;
          node = r.node;
          undoFrom = () => keep(fromDraft, r.site);
        }
        if (!node) return;
        // …and into the condition.
        const r = insertStep(toSite ?? asSite(toDraft!), condId, ruleId, node, index);
        if ("error" in r) return flash(r.error);
        remember();
        undoFrom?.();
        if (toSite) stage(r.site, `${toSite.host}: ${stepLabel(node)} into the condition`);
        else keep(toDraft!, r.site);
      },
      // A new block, made straight inside.
      add: (owner, condId, ruleId, choice) => {
        if (readOnly) return;
        const site = siteFor(owner);
        const dr = draftOf(owner);
        const r = newInside(site ?? (dr ? asSite(dr) : looseSite), condId, ruleId, choice);
        if ("error" in r) return flash(r.error);
        if (site) stage(r.site, `${site.host}: new ${stepWord[stepChoices[choice].kind]} in a rule`);
        else if (dr) {
          remember();
          keep(dr, r.site);
        }
      },
      // A condition's rules: add, remove, move, switch on or off.
      rule: (owner, condId, op) => {
        if (readOnly) return;
        const site = siteFor(owner);
        const dr = draftOf(owner);
        const base = site ?? (dr ? asSite(dr) : undefined);
        if (!base) return;
        const cond = findStep(base, condId)?.node;
        const next =
          "add" in op
            ? addRule(base, condId)
            : "remove" in op
              ? removeRule(base, condId, op.remove)
              : "move" in op
                ? moveRule(base, condId, op.move, op.to)
                : updateRule(base, condId, op.toggle, { state: cond?.rules?.find((x) => x.id === op.toggle)?.state ? "" : "pass" });
        const what = "add" in op ? "added a rule" : "remove" in op ? "removed a rule" : "move" in op ? "moved a rule" : "switched a rule";
        if (site) stage(next, `${site.host}: ${what}`);
        else if (dr) {
          remember();
          keep(dr, next);
        }
      },
    };
  });
  // The note callback above is set once; it reaches the current notes and remember() through this.
  const noteEdit = useRef<((id: string, text: string) => void) | null>(null);
  const switchRef = useRef<((site: string, node: string, st: ApiStepState, passTo?: string) => void) | null>(null);
  const exitRef = useRef<((site: string, node: string, edge: string) => void) | null>(null);
  useEffect(() => {
    // Staged too: traffic moves when you press Save, not while you are still looking.
    exitRef.current = (siteId, nodeId, edgeId) => {
      const site = siteOf(siteId);
      const edge = site?.routes.edges.find((e) => e.id === edgeId && e.from === nodeId);
      if (!site || !edge || readOnly) return;
      stage(setActive(site, nodeId, edgeId), `${site.host}: switch → ${edge.name || nodeName(site, edge.to, state.services)}`);
    };
    noteEdit.current = (id, text) => {
      if (notes.find((n) => n.id === id)?.text === text) return;
      remember();
      setNotes((ns) => ns.map((n) => (n.id === id ? { ...n, text } : n)));
    };
    // A step's switch, on the map: staged like any other change, so Save puts it on the edge.
    switchRef.current = (siteId, nodeId, st, passTo) => {
      const site = siteOf(siteId);
      const n = site ? findStep(site, nodeId)?.node : undefined;
      if (!site || !n || readOnly) return;
      const what = st === "pass" ? "switched off (lets traffic through)" : st === "block" ? "switched off (stops traffic)" : "switched on";
      let next = setStepState(site, nodeId, st);
      // A split or a balancer off: everything down the cable picked for it.
      if (n.kind === "splitter" || n.kind === "balance") next = updateStep(next, nodeId, { pass_to: st === "pass" ? passTo : undefined });
      stage(next, `${site.host}: ${stepLabel(n)} ${what}`);
    };
  });

  // Keys: F fullscreen, Escape closes, Delete removes the selected step or cable.
  const keyRef = useRef<(e: KeyboardEvent) => void>(() => {});
  useEffect(() => {
    keyRef.current = (e: KeyboardEvent) => {
      if (typing(e.target)) return;
      // Ctrl+Z undoes, Ctrl+Shift+Z or Ctrl+Y redoes (Cmd on a Mac).
      if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key.toLowerCase() === "z" || e.key.toLowerCase() === "y")) {
        e.preventDefault();
        if (e.key.toLowerCase() === "y" || e.shiftKey) redo();
        else undo();
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key.toLowerCase() === "f") {
        e.preventDefault();
        toggleFull();
      } else if (e.key === "Escape") {
        setSelected(null);
        setFocus(null);
        setMenu(null);
        setPicked(new Set());
      } else if (e.key === "Delete" || e.key === "Backspace") {
        removeSelected();
      }
    };
  });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => keyRef.current(e);
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  /* ---------------- selecting many: a box, like a desktop ---------------- */

  // Hold still on empty map for a moment (or double-click) and drag: a blue box. What lies
  // wholly inside it is selected; drag one of them and they all move; group them from the bar.
  // Ctrl or Cmd + click adds or removes one. Esc clears.
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [marquee, setMarquee] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null);
  const boxing = useRef(false);
  const justBoxed = useRef(false);
  const lastUp = useRef<{ x: number; y: number; t: number } | null>(null);
  // While a box is drawn the map must not pan: stop React Flow's own mouse and touch moves.
  // Registered once, before any drag starts, so it runs ahead of the pan handlers.
  useEffect(() => {
    const block = (e: Event) => {
      if (boxing.current) e.stopImmediatePropagation();
    };
    window.addEventListener("mousemove", block, true);
    window.addEventListener("touchmove", block, { capture: true, passive: false });
    return () => {
      window.removeEventListener("mousemove", block, true);
      window.removeEventListener("touchmove", block, true);
    };
  }, []);
  const selectable = (id: string) => id !== "popup" && !id.startsWith("group:") && !id.startsWith("frame:") && !id.startsWith("block:");
  const onCanvasPointerDown = (e: React.PointerEvent) => {
    const target = e.target as Element;
    if (e.button !== 0 || readOnly || !target.closest(".react-flow__pane") || target.closest(".react-flow__node, .react-flow__edge")) return;
    const r = canvas.current?.getBoundingClientRect();
    if (!r) return;
    const start = { x: e.clientX, y: e.clientY };
    const add = e.ctrlKey || e.metaKey || e.shiftKey;
    const begin = () => {
      boxing.current = true;
      setMarquee({ x0: start.x - r.left, y0: start.y - r.top, x1: start.x - r.left, y1: start.y - r.top });
    };
    // A second press right after a click on the same spot: draw at once.
    const lu = lastUp.current;
    const double = !!lu && Date.now() - lu.t < 400 && Math.hypot(lu.x - start.x, lu.y - start.y) < 8;
    let timer = 0;
    if (double) begin();
    else timer = window.setTimeout(begin, 280);
    const move = (ev: PointerEvent) => {
      if (!boxing.current) {
        if (Math.hypot(ev.clientX - start.x, ev.clientY - start.y) > 5) window.clearTimeout(timer); // moved first: it's a pan
        return;
      }
      setMarquee((m) => m && { ...m, x1: ev.clientX - r.left, y1: ev.clientY - r.top });
    };
    const up = (ev: PointerEvent) => {
      window.clearTimeout(timer);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      if (!boxing.current) {
        lastUp.current = { x: ev.clientX, y: ev.clientY, t: Date.now() };
        return;
      }
      boxing.current = false;
      lastUp.current = null;
      setMarquee(null);
      const a = screenToFlowPosition({ x: Math.min(start.x, ev.clientX), y: Math.min(start.y, ev.clientY) });
      const b = screenToFlowPosition({ x: Math.max(start.x, ev.clientX), y: Math.max(start.y, ev.clientY) });
      // Wholly inside, not just touched.
      const inside = getNodes()
        .filter((n) => selectable(n.id) && !n.hidden)
        .filter((n) => {
          const w = n.measured?.width ?? n.width ?? 0;
          const h = n.measured?.height ?? n.height ?? 0;
          return w > 0 && n.position.x >= a.x && n.position.y >= a.y && n.position.x + w <= b.x && n.position.y + h <= b.y;
        })
        .map((n) => n.id);
      setPicked((p) => new Set(add ? [...p, ...inside] : inside));
      if (inside.length) setSelected(null);
      // The browser follows the release with a click on the empty map, which React Flow takes
      // as "clear the selection". That click belongs to the box: swallow it before anyone sees it.
      justBoxed.current = true;
      const swallow = (c: MouseEvent) => {
        c.stopImmediatePropagation();
        c.preventDefault();
      };
      window.addEventListener("click", swallow, { capture: true, once: true });
      setTimeout(() => {
        window.removeEventListener("click", swallow, true);
        justBoxed.current = false;
      }, 250);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  };
  /** A new group block: empty at a place on the map, or around steps that were picked. */
  const newBlock = (at?: { x: number; y: number }, members: string[] = []) => {
    remember();
    const id = uidShort();
    const n = blocks.length + 1;
    setBlocks((bs) => [...bs.map((b) => ({ ...b, members: b.members.filter((m) => !members.includes(m)) })), { id, name: `Group ${n}`, members }]);
    if (at) setPositions((p) => ({ ...p, [`block:${id}`]: at }));
  };
  /** A step dropped on an open block goes in it (out of any other block). */
  const joinBlock = (blockId: string, canvasId: string) => {
    const b = blocks.find((x) => x.id === blockId);
    if (!b || b.members.includes(canvasId)) return;
    remember();
    setBlocks((bs) => bs.map((x) => ({ ...x, members: x.id === blockId ? [...x.members, canvasId] : x.members.filter((m) => m !== canvasId) })));
  };
  const leaveBlock = (canvasId: string) => {
    remember();
    setBlocks((bs) => bs.map((b) => ({ ...b, members: b.members.filter((m) => m !== canvasId) })));
  };
  const editBlock = (blockId: string, op: BlockOp) => {
    if (readOnly) return;
    // Pulled by a corner or an edge: its new size and place, as it moves (one undo step for the pull).
    if ("resize" in op) {
      const { x, y, width, height } = op.resize;
      setBlocks((bs) => bs.map((b) => (b.id === blockId ? { ...b, w: Math.round(width), h: Math.round(height) } : b)));
      setPositions((p) => ({ ...p, [`block:${blockId}`]: { x, y } }));
      return;
    }
    remember();
    if ("resizeStart" in op) return;
    const block = blocks.find((b) => b.id === blockId);
    if (!block) return;
    // Port steps taken out of the routes with their cables: nothing is joined up in their place.
    const dropPorts = (nodes: (string | undefined)[]) => {
      const site = block.site ? siteOf(block.site) : undefined;
      const ids = nodes.filter((n): n is string => !!n && !!site?.routes.nodes.some((x) => x.id === n));
      if (!site || !ids.length) return;
      stage(
        ids.reduce((s, id) => removeStep(s, id), site),
        `${site.host}: ${block.name}'s ${ids.length === 1 ? "port" : "ports"} removed`,
      );
    };
    if ("remove" in op) {
      // Its steps stay where they are; its ports go with their cables, and nothing is joined up.
      dropPorts([...portsOf(block).ins, ...portsOf(block).outs].map((p) => p.node));
      return setBlocks((bs) => bs.filter((b) => b.id !== blockId));
    }
    if ("addPort" in op) {
      const list = op.addPort === "in" ? portsOf(block).ins : portsOf(block).outs;
      const taken = new Set(list.map((p) => p.id));
      let i = list.length + 1;
      while (taken.has(`${op.addPort === "in" ? "i" : "o"}${i}`)) i++;
      const next = [...list, { id: `${op.addPort === "in" ? "i" : "o"}${i}` }];
      return setBlocks((bs) => bs.map((b) => (b.id === blockId ? { ...b, ...(op.addPort === "in" ? { ins: next } : { outs: next }) } : b)));
    }
    if ("removePort" in op) {
      const { dir, id } = op.removePort;
      const list = dir === "in" ? portsOf(block).ins : portsOf(block).outs;
      if (list.length <= 1) return flash(`A block keeps at least one way ${dir}.`);
      dropPorts([list.find((p) => p.id === id)?.node]);
      const next = list.filter((p) => p.id !== id);
      return setBlocks((bs) => bs.map((b) => (b.id === blockId ? { ...b, ...(dir === "in" ? { ins: next } : { outs: next }) } : b)));
    }
    if ("renamePort" in op) {
      // An empty name goes back to "in", "in 2"…
      const { dir, id, name } = op.renamePort;
      const list = dir === "in" ? portsOf(block).ins : portsOf(block).outs;
      const next = list.map((p) => {
        if (p.id !== id) return p;
        const rest: TopoPort = { ...p };
        delete rest.name;
        return name.trim() ? { ...rest, name: name.trim().slice(0, 40) } : rest;
      });
      return setBlocks((bs) => bs.map((b) => (b.id === blockId ? { ...b, ...(dir === "in" ? { ins: next } : { outs: next }) } : b)));
    }
    setBlocks((bs) =>
      bs.map((b) => {
        if (b.id !== blockId) return b;
        if ("rename" in op) return { ...b, name: op.rename.trim() || b.name };
        if (!b.collapsed) {
          // Folded where its box was: top left of its steps.
          const box = mapNodes.find((n) => n.id === `block:${b.id}`);
          if (box) setPositions((p) => ({ ...p, [`block:${b.id}`]: box.position }));
        }
        return { ...b, collapsed: !b.collapsed };
      }),
    );
  };
  const blockRef = useRef(editBlock);
  const groupRef = useRef(renameGroup);
  useEffect(() => {
    blockRef.current = editBlock;
    groupRef.current = renameGroup;
  });

  /** Put many in one group, out of any they were in. */
  const groupMany = (ids: string[], name: string) => {
    if (!ids.length || !name.trim()) return;
    remember();
    setGroups((gs) => [
      ...gs.map((g) => ({ ...g, members: g.members.filter((m) => !ids.includes(m)) })).filter((g) => g.members.length),
      { id: uidShort(), name: name.trim(), members: ids },
    ]);
    flash(`Grouped ${ids.length} as ${name.trim()}`);
  };

  const onNodesChange = (changes: NodeChange<TopoNode>[]) => {
    const moved: Record<string, { x: number; y: number }> = {};
    const sized: Record<string, { width: number; height: number }> = {};
    // React Flow's own selection (a click, Ctrl or Cmd + click): kept in picked.
    const selChanges = changes.filter((c): c is Extract<NodeChange<TopoNode>, { type: "select" }> => c.type === "select" && selectable(c.id));
    if (selChanges.length)
      setPicked((p) => {
        const n = new Set(p);
        for (const c of selChanges) {
          if (c.selected) n.add(c.id);
          else n.delete(c.id);
        }
        return n.size === p.size && [...n].every((x) => p.has(x)) ? p : n;
      });
    for (const c of changes) {
      // The popup moves on its own and is not part of the saved layout.
      if (c.type === "position" && c.position && c.id === "popup") setPopupAt({ key: popupKey, pos: c.position, manual: true });
      else if (c.type === "position" && c.position && c.id.startsWith("group:")) {
        // A group frame is drawn around its members: dragging it moves them by as much.
        const frame = mapNodes.find((n) => n.id === c.id);
        const g = groups.find((x) => `group:${x.id}` === c.id);
        if (!frame || !g) continue;
        const dx = c.position.x - frame.position.x;
        const dy = c.position.y - frame.position.y;
        for (const m of g.members) {
          const n = mapNodes.find((x) => x.id === m);
          if (n) moved[m] = { x: n.position.x + dx, y: n.position.y + dy };
        }
      } else if (c.type === "position" && c.position && c.id.startsWith("block:")) {
        // An open block is drawn around its steps: dragging it by its bar moves them, and its
        // own place, by as much. Folded, it is one box with a place of its own. (Pulling its
        // corners comes through its resizer instead: editBlock, resize.)
        if (!c.dragging) continue;
        const box = mapNodes.find((n) => n.id === c.id);
        const b = blocks.find((x) => `block:${x.id}` === c.id);
        if (!box || !b) continue;
        if (b.collapsed || !b.members.length) {
          moved[c.id] = c.position;
          continue;
        }
        const dx = c.position.x - box.position.x;
        const dy = c.position.y - box.position.y;
        for (const m of b.members) {
          const n = mapNodes.find((x) => x.id === m);
          if (n) moved[m] = { x: n.position.x + dx, y: n.position.y + dy };
        }
        if (b.w && b.h) moved[c.id] = { x: (positions[c.id]?.x ?? box.position.x) + dx, y: (positions[c.id]?.y ?? box.position.y) + dy };
      } else if (c.type === "position" && c.position) moved[c.id] = c.position;
      if (c.type === "dimensions" && c.dimensions) sized[c.id] = c.dimensions;
    }
    if (Object.keys(moved).length) setPositions((p) => ({ ...p, ...moved }));
    // Keep what React Flow measured, so redrawn nodes never hide while they are measured again.
    if (Object.keys(sized).length) setDims((d) => ({ ...d, ...sized }));
  };

  // Anything that differs from what is saved: routes and checks, positions, loose steps, what is on the map.
  const sameList = (a?: string[] | null, b?: string[] | null) => JSON.stringify([...(a ?? [])].sort()) === JSON.stringify([...(b ?? [])].sort());
  const same = (a: unknown, b: unknown) => JSON.stringify(a ?? []) === JSON.stringify(b ?? []);
  const layoutDirty =
    !samePositions(positions, saved.positions) ||
    !same(drafts, saved.drafts) ||
    (placed !== null && !sameList(placed, saved.placed)) ||
    !same(notes, saved.notes) ||
    !same(groups, saved.groups) ||
    !same(blocks, saved.blocks) ||
    !same(templates, saved.templates);

  /** Save: changed sites go to the edge as one changeset, then the layout is stored. */
  const save = async () => {
    setBusy(true);
    setProblems([]);
    try {
      const sites = Object.values(pending);
      if (sites.length) await applyChangeset(sites, log.join("; ").slice(0, 240) || "Topology edit");
      const layout: TopoLayout = { positions, drafts, ...(placed ? { placed } : {}), notes, groups, templates, blocks };
      const where = layoutDirty ? await saveLayout(layout) : "edge";
      setSaved(layout);
      setPending({});
      setLog([]);
      setShowLog(false);
      flash(
        sites.length
          ? `Saved · ${sites.length} ${sites.length === 1 ? "site" : "sites"} live together, no reload`
          : where === "browser"
            ? "Layout saved in this browser"
            : "Layout saved",
      );
    } catch (e) {
      const err = e as ApiError;
      setProblems(err.problems?.length ? err.problems.map((p) => `${p.path}: ${p.message}`) : [err.message]);
    } finally {
      setBusy(false);
    }
  };

  const discard = () => {
    setPending({});
    setLog([]);
    setProblems([]);
    setShowLog(false);
    setPositions(saved.positions);
    setDrafts(saved.drafts);
    setPlaced(saved.placed ?? null);
    setNotes(saved.notes ?? []);
    setGroups(saved.groups ?? []);
    setBlocks(saved.blocks ?? []);
    setTemplates(saved.templates ?? []);
    setSelected(null);
    undoStack.current = [];
    redoStack.current = [];
    bumpHistory();
  };

  const pick = (n: TopoNode) => {
    setHistory(false);
    if (n.data.role === "site") {
      setSelected({ kind: "site", id: n.data.site!.id, at: n.id });
      setFocus(n.id);
    } else if (n.data.role === "target") {
      const local = n.id.startsWith("t:local:") ? routeEnd(n.id, state.sites) : null;
      if (local) {
        // A fixed response or a redirect is a step of its site: edit it like one.
        setSelected({ kind: "step", site: local.site, node: local.node, at: n.id });
        setFocus(n.id); // the path to it, not every cable of the site
        return;
      }
      setSelected({ kind: "target", key: n.data.target!.key, at: n.id });
      setFocus(n.id);
    } else if (n.data.draft && n.data.inner) {
      setSelected({ kind: "draft", id: n.data.inner.id, at: n.id });
      setFocus(null);
    } else if (n.data.siteId && n.data.inner) {
      setSelected({ kind: "step", site: n.data.siteId, node: n.data.inner.id, at: n.id });
      setFocus(n.id); // the path through this step only
    } else clear();
  };

  const clear = () => {
    setSelected(null);
    setFocus(null);
  };

  const centre = (nodeId: string) => {
    const n = getNode(nodeId);
    if (n) fitView({ nodes: [n], maxZoom: 1, duration: 300, padding: 2 });
  };

  /* ---------------- what is selected ---------------- */

  const pendingCount = Object.keys(pending).length;
  const dirty = pendingCount > 0 || layoutDirty;
  const unsavedWords = [
    pendingCount ? `${pendingCount} ${pendingCount === 1 ? "site" : "sites"} changed` : "",
    layoutDirty ? (drafts.length ? `layout · ${drafts.length} loose ${drafts.length === 1 ? "step" : "steps"}` : "layout moved") : "",
  ]
    .filter(Boolean)
    .join(" · ");
  const shared = [...targets.values()].filter((t) => links.filter((l) => l.target === t.key).length > 1).length;

  const sel = selected;
  const selSite = sel?.kind === "site" ? siteOf(sel.id) : undefined;
  const selTarget = sel?.kind === "target" ? targets.get(sel.key) : undefined;
  const ownerSite = sel?.kind === "step" || sel?.kind === "cable" ? siteOf(sel.site) : undefined;
  const selStep = sel?.kind === "step" && ownerSite ? findStep(ownerSite, sel.node)?.node : undefined;
  const selCable =
    sel?.kind === "cable" && ownerSite ? (sel.edge === FRONT_CABLE ? frontCable(ownerSite) : ownerSite.routes.edges.find((e) => e.id === sel.edge)) : undefined;
  const selDraft = sel?.kind === "draft" ? drafts.find((x) => x.id === sel.id) : undefined;
  const selWire = sel?.kind === "wire" ? blocks.find((b) => b.id === sel.block)?.wires?.find((w) => w.id === sel.wire) : undefined;
  /** One end of a cable kept with a group block: a port of the block, or a loose step in it. */
  const wireEnd = (canvas: string, handle?: string | null) => {
    if (canvas.startsWith("block:")) {
      const b = blocks.find((x) => `block:${x.id}` === canvas);
      const [dir, slot] = (handle ?? "").split(":");
      const ps = b ? (dir === "in" ? portsOf(b).ins : portsOf(b).outs) : [];
      const i = ps.findIndex((p) => p.id === slot);
      return ps[i]?.name || `${dir}${ps.length > 1 ? ` ${i + 1}` : ""}`;
    }
    const dr = canvas.startsWith("draft:") ? drafts.find((x) => x.id === canvas.slice(6)) : undefined;
    if (!dr) return canvas;
    const n = draftNode(dr);
    return nodeName({ ...looseSite, routes: { nodes: [n], edges: [] } }, n.id, state.services);
  };
  const backToSite = (id: string) => setSelected({ kind: "site", id, at: `site:${id}` });

  // The selected thing's details, shown in a popup that is itself a node on the map.
  const popupKey = sel ? `${sel.kind}:${"id" in sel ? sel.id : ""}${"key" in sel ? sel.key : ""}${"node" in sel ? sel.node : ""}${"edge" in sel ? sel.edge : ""}${"wire" in sel ? sel.wire : ""}` : "";
  const testSite = sel?.kind === "test" ? siteOf(sel.site) : undefined;
  const popupContent: React.ReactNode =
    testSite ? (
      <TestPanel key={`test:${testSite.id}`} site={testSite} services={state.services} onTrail={showTrail} />
    ) : selSite ? (
      <SitePanel
        site={selSite}
        links={links.filter((l) => l.site === selSite.id)}
        targets={targets}
        readOnly={readOnly}
        onEdit={() => editSite(selSite.id)}
        onAddStep={(kind) => addTo(selSite, kind)}
        onOpenStep={(nodeId) => {
          const at = `in:${selSite.id}:${nodeId}`;
          setSelected({ kind: "step", site: selSite.id, node: nodeId, at });
          setFocus(at);
        }}
        onLink={(key) => link(selSite.id, key)}
        onUnlink={(key) => unlink(selSite.id, key)}
        onFocusTarget={(key) => (setSelected({ kind: "target", key, at: `t:${key}` }), setFocus(`t:${key}`), centre(`t:${key}`))}
      />
    ) : selTarget ? (
      <TargetPanel
        target={selTarget}
        links={links.filter((l) => l.target === selTarget.key)}
        sites={state.sites}
        readOnly={readOnly}
        onLink={(siteId) => link(siteId, selTarget.key)}
        onUnlink={(siteId) => unlink(siteId, selTarget.key)}
        onFocusSite={(id) => (setSelected({ kind: "site", id, at: `site:${id}` }), setFocus(`site:${id}`), centre(`site:${id}`))}
        onForget={selTarget.kind === "tunnel" ? () => forgetTunnel(selTarget.key) : undefined}
      />
    ) : ownerSite && selStep ? (
      <StepPanel
        key={`${ownerSite.id}:${selStep.id}`}
        site={ownerSite}
        node={selStep}
        services={state.services}
        readOnly={readOnly}
        onChange={(patch, what) => stage(updateStep(ownerSite, selStep.id, patch), `${ownerSite.host}: ${what}`)}
        onEdgeWeight={(edgeId, w) => stage(setEdgeWeight(ownerSite, edgeId, w), `${ownerSite.host}: branch → ${w}%`)}
        onRemove={() => {
          stage(removeStep(ownerSite, selStep.id), `${ownerSite.host}: removed a step`);
          backToSite(ownerSite.id);
        }}
        onBack={() => backToSite(ownerSite.id)}
        onPipeline={(pipeline, what) => stage({ ...ownerSite, pipeline }, `${ownerSite.host}: ${what}`)}
        onPromote={(edgeId) => stage(promoteEdge(ownerSite, edgeId), `${ownerSite.host}: new main cable for the failover`)}
        onNameExit={(edgeId, name) => stage(nameCable(ownerSite, edgeId, name), `${ownerSite.host}: ${name.trim() ? `exit named ${name.trim()}` : "exit name removed"}`)}
        onSwap={() => {
          const r = swapBranches(ownerSite, selStep.id);
          if ("error" in r) return flash(r.error);
          stage(r.site, `${ownerSite.host}: swapped the two cables of ${stepWord[selStep.kind as StepKind] ?? "a step"}`);
        }}
      />
    ) : selDraft ? (
      <StepPanel
        key={`draft:${selDraft.id}`}
        site={{ ...looseSite, routes: { nodes: [draftNode(selDraft)], edges: [] } }}
        node={draftNode(selDraft)}
        services={state.services}
        readOnly={readOnly}
        onChange={(patch) => setDrafts((ds) => ds.map((x) => (x.id === selDraft.id ? { ...x, props: { ...x.props, ...patch } } : x)))}
        onEdgeWeight={() => {}}
        onRemove={() => (dropDraft(selDraft.id), setSelected(null))}
        onBack={clear}
      />
    ) : ownerSite && selCable ? (
      <div className="flex flex-col gap-4">
      <CablePanel
        key={`${ownerSite.id}:${selCable.id}@${selCable.weight ?? ""}`}
        site={ownerSite}
        edge={selCable}
        services={state.services}
        readOnly={readOnly}
        stats={preview ? undefined : edgeStats[ownerSite.id]?.[selCable.id]}
        onWeight={(w) => stage(setEdgeWeight(ownerSite, selCable.id, w), `${ownerSite.host}: branch → ${w}%`)}
        onNodeChange={(nodeId, patch, what) => stage(updateStep(ownerSite, nodeId, patch), `${ownerSite.host}: ${what}`)}
        onRemove={() => {
          stage(unwire(ownerSite, selCable.id), `${ownerSite.host}: removed a cable`);
          backToSite(ownerSite.id);
        }}
        onBack={() => backToSite(ownerSite.id)}
      />
      {!preview && !pending[ownerSite.id] && selCable.id !== FRONT_CABLE && <ThroughCable key={`thru:${ownerSite.id}:${selCable.id}`} siteId={ownerSite.id} edgeId={selCable.id} onTrail={showTrail} />}
      </div>
    ) : sel?.kind === "wire" && selWire ? (
      <div className="flex flex-col gap-6">
        <div>
          <p className="label">Cable</p>
          <h2 className="display mt-1 text-[20px] leading-snug break-all">
            {wireEnd(selWire.from, selWire.fromHandle)}
            <span className="text-faint"> → </span>
            {wireEnd(selWire.to, selWire.toHandle)}
          </h2>
        </div>
        {!readOnly && (
          <button type="button" className="btn btn--danger self-start" onClick={() => (remember(), dropBlockWire(sel.block, sel.wire), setSelected(null))}>
            <Unplug size={15} /> Remove cable
          </button>
        )}
      </div>
    ) : null;

  // Beside its item, and wholly on screen: to the right if it fits, else to the left, and moved
  // up when it would run past the bottom (the tools and Save bar sit there). Where you dragged
  // it once you have; that place then stays.
  // No taller than the visible map minus the margins (16 px above, 84 below for the tools and
  // Save bar), in map units; a longer popup scrolls inside instead of running off the screen.
  const popupMaxH = () => Math.max(240, Math.min(580 * getViewport().zoom, box.h - 100)) / getViewport().zoom;
  const fitPopup = (): { x: number; y: number } => {
    if (!sel) return { x: 0, y: 0 };
    const { x: vx, y: vy, zoom } = getViewport();
    const view = { left: -vx / zoom, top: -vy / zoom, right: (box.w - vx) / zoom, bottom: (box.h - vy) / zoom };
    const pw = dims.popup?.width ?? 380;
    const ph = Math.min(dims.popup?.height ?? 460, popupMaxH());
    const gap = 24 / zoom;
    const m = { side: 16 / zoom, top: 16 / zoom, bottom: 84 / zoom };
    let a = { x: 0, y: 0, w: 0, h: 0 };
    if (typeof sel.at !== "string") a = { x: sel.at.x, y: sel.at.y, w: 0, h: 0 };
    else {
      const n = nodes.find((x) => x.id === sel.at);
      if (n) a = { x: n.position.x, y: n.position.y, w: n.measured?.width ?? dims[n.id]?.width ?? 240, h: n.measured?.height ?? dims[n.id]?.height ?? 80 };
    }
    let x = a.x + a.w + gap;
    if (x + pw > view.right - m.side) x = a.x - gap - pw; // no room on the right: the left
    x = Math.min(Math.max(x, view.left + m.side), view.right - m.side - pw);
    let y = a.y - 12 / zoom;
    y = Math.min(y, view.bottom - m.bottom - ph); // not past the bottom
    y = Math.max(y, view.top + m.top); // nor above the top (a popup taller than the view starts at the top)
    return { x, y };
  };
  const popupPos = popupAt?.key === popupKey ? popupAt.pos : fitPopup();
  // Remember where it opened, so panning the map moves it with the map instead of re-fitting;
  // fit once more when its real height is first measured, unless it was dragged.
  const popupH = dims.popup?.height;
  useEffect(() => {
    if (!sel || !popupKey) return;
    if (popupAt?.key === popupKey && (popupAt.manual || popupAt.h === popupH)) return;
    const pos = fitPopup();
    const id = requestAnimationFrame(() => setPopupAt({ key: popupKey, pos, manual: false, h: popupH }));
    return () => cancelAnimationFrame(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [popupKey, popupH]);
  // What is selected is drawn so, and React Flow moves all of it when one is dragged.
  const pickedNodes = picked.size ? mapNodes.map((n) => (picked.has(n.id) ? { ...n, selected: true } : n)) : mapNodes;
  const flowNodes: TopoNode[] =
    sel && popupContent
      ? [
          ...pickedNodes,
          {
            id: "popup",
            type: "popup",
            position: popupPos,
            dragHandle: ".popup-drag",
            selectable: false,
            connectable: false,
            zIndex: 1000,
            measured: dims.popup,
            data: { role: "popup", content: popupContent, onClose: clear, maxH: popupMaxH() },
          },
        ]
      : pickedNodes;

  /** Right-click: a menu at the pointer, for the map or the thing under it. */
  const openMenu = (e: React.MouseEvent | MouseEvent, on: Menu["on"]) => {
    e.preventDefault();
    const r = canvas.current?.getBoundingClientRect();
    if (!r) return;
    setMenu({ x: e.clientX - r.left, y: e.clientY - r.top, flow: screenToFlowPosition({ x: e.clientX, y: e.clientY }), on });
  };
  return (
    <div className="relative flex h-[calc(100vh-var(--topbar))] flex-col bg-bg">
      <header className="flex flex-wrap items-center gap-x-6 gap-y-3 border-b border-line px-5 py-4 md:px-8">
        <div className="mr-auto flex items-baseline gap-3">
          <h1 className="text-h1">Topology</h1>
          <p className="text-[13.5px] text-muted">
            {state.sites.length} sites · {targets.size} destinations · <span className="text-accent">{shared} shared</span>
          </p>
        </div>
        <label className="flex h-10 w-full items-center gap-2.5 rounded-xl bg-surface px-3.5 transition-shadow focus-within:shadow-[0_0_0_2px_var(--accent)] sm:w-[280px]">
          <Search size={16} strokeWidth={1.6} className="text-muted" />
          <span className="sr-only">Find a site or service</span>
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find a site or service" className="h-full min-w-0 flex-1 bg-transparent outline-none placeholder:text-faint" />
          {q && (
            <button type="button" aria-label="Clear search" onClick={() => setQ("")} className="text-muted hover:text-ink">
              <X size={15} />
            </button>
          )}
        </label>
        {tags.length > 0 && <TagFilter tags={tags} value={tag} onChange={setTag} />}
        <div className="flex items-center gap-2">
          <Link href="/sites/new" className="btn btn--secondary">
            <Plus size={15} /> Site
          </Link>
          <Link href="/services/new" className="btn btn--secondary">
            <Plus size={15} /> Service
          </Link>
          <button type="button" className={cn("btn", history ? "btn--primary" : "btn--secondary")} aria-pressed={history} onClick={() => (setHistory((h) => !h), setSelected(null))}>
            <History size={15} /> History
          </button>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="seg" role="group" aria-label="What the map shows">
            <button type="button" aria-pressed={!infra} onClick={() => setInfra(false)}>
              Routes
            </button>
            <button type="button" aria-pressed={infra} onClick={() => setInfra(true)} title="Destinations grouped by the machine they run on">
              Infrastructure
            </button>
          </div>
          {apiEnabled && !preview && (
            <button
              type="button"
              className={cn("btn btn--sm", replay ? "btn--primary" : "btn--quiet")}
              aria-pressed={!!replay}
              onClick={() => (replay ? setReplay(null) : void startReplay())}
              title="Play the last hour of traffic on the map, minute by minute"
            >
              <Rewind size={14} /> Last hour
            </button>
          )}
          <div className="relative">
            <button type="button" className="btn btn--quiet btn--sm" aria-expanded={exportOpen} onClick={() => setExportOpen((v) => !v)}>
              <Download size={14} /> Export
            </button>
            {exportOpen && (
              <div className="absolute top-10 left-0 z-30 w-[200px] rounded-xl border border-line bg-bg p-1.5 shadow-[0_20px_48px_rgba(17,17,17,0.16)]">
                <MenuItem icon={Download} label="Picture (PNG)" onClick={() => void exportMap("png")} />
                <MenuItem icon={Download} label="Drawing (SVG)" onClick={() => void exportMap("svg")} />
              </div>
            )}
          </div>
        </div>
      </header>

      {/* The map. Fullscreen takes this alone; clip, not hidden, so focusing never scrolls it sideways. */}
      <div
        ref={canvas}
        className={cn("relative min-h-0 flex-1 overflow-clip bg-bg", marquee && "cursor-crosshair")}
        onPointerDown={onCanvasPointerDown}
        onDragOver={(e) => e.dataTransfer.types.includes(STEP_MIME) && e.preventDefault()}
        onDrop={dropOut}
      >
        {loaded && state.sites.length === 0 && state.services.length === 0 ? (
          <div className="grid h-full place-items-center px-6 text-center">
            <div>
              <p className="display text-[24px]">Nothing on this edge yet</p>
              <p className="mt-2 text-muted">Add a site and the services it sends traffic to; they show up here, connected.</p>
              <div className="mt-6 flex justify-center gap-2">
                <Link href="/sites/new" className="btn btn--primary">
                  <Plus size={15} /> Add a site
                </Link>
                <Link href="/services/new" className="btn btn--secondary">
                  <Plus size={15} /> Add a service
                </Link>
              </div>
            </div>
          </div>
        ) : (
          <ReactFlow<TopoNode, TopoEdge>
            nodes={flowNodes}
            edges={mapEdges}
            nodeTypes={topoNodeTypes}
            edgeTypes={topoEdgeTypes}
            onNodesChange={onNodesChange}
            onNodeDragStart={() => remember()}
            onNodeDragStop={(e, n) => dropInto(e, n)}
            onConnect={onConnect}
            onReconnect={onReconnect}
            connectionLineStyle={{ stroke: "var(--accent)", strokeWidth: 3, strokeLinecap: "round" }}
            snapToGrid={snap}
            snapGrid={[16, 16]}
            edgesReconnectable={!readOnly}
            isValidConnection={(c) =>
              !readOnly &&
              !!c.source &&
              !!c.target &&
              c.source !== c.target &&
              (c.source.startsWith("site:") || c.source.startsWith("in:") || c.source.startsWith("draft:") || c.source.startsWith("block:")) &&
              (c.target.startsWith("t:") || c.target.startsWith("in:") || c.target.startsWith("draft:") || c.target.startsWith("block:"))
            }
            onNodeClick={(e, n) => n.data.role !== "popup" && !(e.ctrlKey || e.metaKey || e.shiftKey) && (setMenu(null), pick(n))}
            onPaneContextMenu={(e) => openMenu(e, { kind: "pane" })}
            onNodeContextMenu={(e, n) => (n.data.role === "popup" ? undefined : openMenu(e, { kind: "node", node: n }))}
            onEdgeContextMenu={(e, edge) => openMenu(e, { kind: "edge", edge })}
            onMoveStart={() => setMenu(null)}
            onEdgeClick={(e, edge) => {
              setHistory(false);
              setMenu(null);
              const d = edge.data;
              if (d?.draftId) {
                setSelected({ kind: "draft", id: d.draftId, at: `draft:${d.draftId}` });
                setFocus(null);
              } else if (d?.blockWire) {
                setSelected({ kind: "wire", ...d.blockWire, at: screenToFlowPosition({ x: e.clientX, y: e.clientY }) });
                setFocus(null);
              } else if (edge.id.startsWith("v:") && d?.siteId) {
                setSelected({ kind: "site", id: d.siteId, at: `site:${d.siteId}` });
                setFocus(`site:${d.siteId}`);
              } else if (d?.siteId && d.edgeId) {
                setSelected({ kind: "cable", site: d.siteId, edge: d.edgeId, at: screenToFlowPosition({ x: e.clientX, y: e.clientY }) });
                setFocus(`x:${d.siteId}:${d.edgeId}`); // this cable alone, not every cable of the site
              }
            }}
            onPaneClick={() => !justBoxed.current && (setMenu(null), clear(), setPicked(new Set()))}
            zoomOnDoubleClick={false}
            selectionKeyCode={null}
            multiSelectionKeyCode={["Meta", "Control", "Shift"]}
            fitView
            fitViewOptions={{ padding: 0.15, maxZoom: 1 }}
            nodesConnectable={!readOnly}
            deleteKeyCode={null}
            minZoom={0.15}
            maxZoom={1.6}
            proOptions={{ hideAttribution: true }}
          >
            {/* the workspace: a dotted board the devices sit on */}
            <Background variant={BackgroundVariant.Dots} gap={22} size={1.4} color="#d3d3ce" bgColor="#f7f7f5" />
            {miniMap && (
              <MiniMap
                pannable
                zoomable
                position="top-right"
                style={{ top: 56 }}
                className="!rounded-xl !shadow-[0_6px_20px_rgba(17,17,17,0.1)]"
                maskColor="rgba(244,244,242,0.7)"
                nodeColor={(n) => (n.type === "site" ? "#141414" : n.type === "note" ? "#f3dc8a" : n.type === "frame" ? "transparent" : n.type === "popup" ? "transparent" : "#c9c9c4")}
                nodeStrokeColor={(n) => (n.type === "frame" ? "#c9c9c4" : "transparent")}
                nodeBorderRadius={8}
              />
            )}
          </ReactFlow>
        )}

        {/* the selection box being drawn */}
        {marquee && (
          <div
            aria-hidden
            className="pointer-events-none absolute z-[8] rounded-[3px] border border-accent bg-accent/10"
            style={{
              left: Math.min(marquee.x0, marquee.x1),
              top: Math.min(marquee.y0, marquee.y1),
              width: Math.abs(marquee.x1 - marquee.x0),
              height: Math.abs(marquee.y1 - marquee.y0),
            }}
          />
        )}

        {/* several selected: what can be done with them together */}
        {picked.size > 1 && !readOnly && <SelectionBar count={picked.size} groups={groups} onBlock={() => (newBlock(undefined, [...picked]), setPicked(new Set()))} onGroup={(name) => (groupMany([...picked], name), setPicked(new Set()))} onJoin={(id) => { remember(); setGroups((gs) => gs.map((g) => ({ ...g, members: g.id === id ? [...new Set([...g.members, ...picked])] : g.members.filter((m) => !picked.has(m)) })).filter((g) => g.members.length)); setPicked(new Set()); }} onClear={() => setPicked(new Set())} />}

        {/* canvas tools */}
        <div className="absolute right-4 bottom-4 z-[5] flex items-center gap-1 rounded-xl bg-bg/90 p-1 shadow-[0_6px_20px_rgba(17,17,17,0.08)] backdrop-blur md:right-16">
          {!readOnly && (
            <>
              <button type="button" className="btn btn--quiet size-9 px-0" title="Undo · Ctrl+Z" aria-label="Undo" disabled={!stacks.undo} onClick={undo}>
                <Undo2 size={15} />
              </button>
              <button type="button" className="btn btn--quiet size-9 px-0" title="Redo · Ctrl+Shift+Z" aria-label="Redo" disabled={!stacks.redo} onClick={redo}>
                <Redo2 size={15} />
              </button>
              <span aria-hidden className="mx-0.5 h-5 w-px bg-line" />
            </>
          )}
          <button type="button" className={cn("btn size-9 px-0 max-sm:hidden", snap ? "btn--secondary" : "btn--quiet")} title="Snap to grid" aria-label="Snap to grid" aria-pressed={snap} onClick={() => setSnap((v) => !v)}>
            <Grid3x3 size={15} />
          </button>
          <button type="button" className={cn("btn size-9 px-0 max-sm:hidden", miniMap ? "btn--secondary" : "btn--quiet")} title="Mini-map" aria-label="Mini-map" aria-pressed={miniMap} onClick={() => setMiniMap((v) => !v)}>
            <MapIcon size={15} />
          </button>
          <button type="button" className="btn btn--quiet size-9 px-0" title="Tidy up: arrange everything automatically" aria-label="Tidy up the map" onClick={tidy}>
            <WandSparkles size={15} />
          </button>
          <button type="button" className="btn btn--quiet size-9 px-0" title="Fit to screen" aria-label="Fit to screen" onClick={() => fitView({ padding: 0.15, maxZoom: 1, duration: 300 })}>
            <Maximize2 size={15} />
          </button>
          <MotionToggle running={live} onToggle={toggleLive} />
          <button type="button" className="btn btn--quiet size-9 px-0" aria-label={full ? "Leave fullscreen (F)" : "Fullscreen (F)"} title={full ? "Leave fullscreen · F" : "Fullscreen · F"} onClick={toggleFull}>
            {full ? <Minimize size={15} /> : <Maximize size={15} />}
          </button>
        </div>

        {/* how to read it: cables, packets, and the colour of each kind of step */}
        <div className="pointer-events-none absolute bottom-4 left-4 z-[5] hidden items-center gap-4 rounded-xl border border-line bg-bg/95 px-3.5 py-2 text-[12px] text-muted shadow-[0_6px_20px_rgba(17,17,17,0.06)] backdrop-blur md:left-6 xl:flex">
          <span className="flex items-center gap-2">
            <svg width="34" height="10" aria-hidden>
              <path d="M1 5H33" stroke="#bdbdb7" strokeWidth="4" strokeLinecap="round" />
              <rect x="13" y="2" width="10" height="6" rx="2" fill="var(--accent)" stroke="#fff" strokeWidth="1.2" />
            </svg>
            requests
          </span>
          <span className="flex items-center gap-2">
            <svg width="26" height="8" aria-hidden>
              <path d="M1 4H25" stroke={COPY_STROKE} strokeWidth="2.5" strokeDasharray={COPY_DASH} />
            </svg>
            copy
          </span>
          <span className="flex items-center gap-2">
            <svg width="26" height="8" aria-hidden>
              <path d="M1 4H25" stroke={OFF_STROKE} strokeWidth="2.5" strokeDasharray={OFF_DASH} strokeLinecap="round" />
            </svg>
            off
          </span>
          <span className="flex items-center gap-2">
            <svg width="26" height="8" aria-hidden>
              <path d="M1 4H25" stroke="var(--err)" strokeWidth="3.5" strokeLinecap="round" />
            </svg>
            errors
          </span>
          <span aria-hidden className="h-4 w-px bg-line" />
          {(["route", "share", "change", "guard", "answer"] as const).map((f) => (
            <span key={f} className="flex items-center gap-1.5">
              <span className={cn("size-2.5 rounded-[3px]", familyTone[f].dot)} />
              {familyTone[f].word}
            </span>
          ))}
        </div>

        {/* the edge right now, in one line */}
        {!preview && loaded && state.sites.length > 0 && (
          <div className="pointer-events-none absolute top-4 right-4 z-[5] hidden items-center gap-3.5 rounded-full border border-line bg-bg/95 py-1.5 pr-4 pl-3 text-[12.5px] shadow-[0_6px_20px_rgba(17,17,17,0.06)] backdrop-blur md:flex">
            <span className={cn("flex items-center gap-1.5 font-semibold", replay ? "text-accent" : live ? "text-ok" : "text-muted")}>
              <span className={cn("size-2 rounded-full", replay ? "bg-accent" : live ? "bg-ok" : "bg-faint")} />
              {replay ? "Replay" : live ? "Live" : "Paused"}
            </span>
            <span className="text-muted">
              <span className="num font-semibold text-ink">{fmtRps(totals.rps)}</span> req/s
            </span>
            <span className={cn("text-muted", totals.err >= 2 && "text-err")}>
              <span className={cn("num font-semibold", totals.err >= 2 ? "text-err" : "text-ink")}>{fmtPct(totals.err)}</span> errors
            </span>
            <span className="text-muted">
              <span className="num font-semibold text-ink">{totals.up}</span>/{totals.all} up
            </span>
            {totals.down > 0 && <span className="num font-semibold text-err">{totals.down} down</span>}
          </div>
        )}

        {/* looking at the past */}
        {preview && (
          <div className="absolute top-4 left-4 z-[6] flex items-center gap-3 rounded-full bg-ink py-1.5 pr-1.5 pl-4 text-[13.5px] text-white shadow-[0_12px_32px_rgba(17,17,17,0.2)] md:left-6">
            <Eye size={15} />
            <span>
              #{preview.snapshot.id} · {preview.changes.length} {preview.changes.length === 1 ? "difference" : "differences"} from now
            </span>
            <button type="button" className="btn h-8 rounded-full bg-white/15 text-white hover:bg-white/25" onClick={() => setPreview(null)}>
              Back to now
            </button>
          </div>
        )}

        {/* a path being played, outages being imagined, the past hour being replayed */}
        {!preview && (trail || whatIf.size > 0 || replay) && (
          <div className="absolute top-4 left-4 z-[6] flex max-w-[calc(100%-2rem)] flex-col items-start gap-2 md:left-6">
            {trail && (
              <div className="flex max-w-full items-center gap-3 rounded-full bg-ink py-1.5 pr-1.5 pl-4 text-[13px] text-white shadow-[0_12px_32px_rgba(17,17,17,0.2)]">
                <Send size={14} className="shrink-0" />
                <span className="min-w-0 truncate">
                  <span className="text-white/60">Path · </span>
                  {trail.title}
                </span>
                <button type="button" className="btn h-8 shrink-0 rounded-full bg-white/15 px-3 text-white hover:bg-white/25" onClick={() => showTrail(trail.trail, trail.title)}>
                  Replay
                </button>
                <button type="button" aria-label="Clear the path" className="grid size-8 shrink-0 place-items-center rounded-full text-white/70 hover:bg-white/15 hover:text-white" onClick={() => setTrail(null)}>
                  <X size={15} />
                </button>
              </div>
            )}
            {whatIf.size > 0 && (
              <div className="flex max-w-full items-center gap-3 rounded-full bg-warn py-1.5 pr-1.5 pl-4 text-[13px] text-white shadow-[0_12px_32px_rgba(17,17,17,0.16)]">
                <TriangleAlert size={14} className="shrink-0" />
                <span className="min-w-0 truncate">
                  What if {[...whatIf].map((k) => targets.get(k)?.label ?? k).join(", ")} {whatIf.size === 1 ? "were" : "were all"} down · numbers are estimates
                </span>
                <button type="button" className="btn h-8 shrink-0 rounded-full bg-white/20 px-3 text-white hover:bg-white/30" onClick={() => setWhatIf(new Set())}>
                  Back to now
                </button>
              </div>
            )}
            {replay && (
              <div className="flex w-[440px] max-w-full items-center gap-3 rounded-full bg-ink py-1.5 pr-1.5 pl-4 text-[13px] text-white shadow-[0_12px_32px_rgba(17,17,17,0.2)]">
                <Rewind size={14} className="shrink-0" />
                <span className="num shrink-0 whitespace-nowrap">
                  {replay.data.minutes[replay.at] ? new Date(replay.data.minutes[replay.at] * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "--:--"}
                </span>
                <input
                  type="range"
                  aria-label="Minute"
                  min={0}
                  max={Math.max(0, replay.data.minutes.length - 1)}
                  value={replay.at}
                  onChange={(e) => setReplay((r) => (r ? { ...r, at: Number(e.target.value) } : r))}
                  className="min-w-0 flex-1 accent-[var(--accent)]"
                />
                <button type="button" className="btn h-8 shrink-0 rounded-full bg-white/15 px-3 text-white hover:bg-white/25" onClick={() => setReplay(null)}>
                  Live
                </button>
              </div>
            )}
          </div>
        )}

        {menu && !readOnly && (
          <ContextMenu
            menu={menu}
            box={box}
            onClose={() => setMenu(null)}
            tunnels={[...targets.values()].filter((t) => t.kind === "tunnel" && t.tunnelId)}
            onTunnel={(id, siteId) => pickTunnel(id, siteId, menu.flow)}
            offMap={offMap}
            more={{
              onEditSite: editSite,
              onTest: (siteId) => {
                setHistory(false);
                setSelected({ kind: "test", site: siteId, at: `site:${siteId}` });
                setFocus(`site:${siteId}`);
              },
              onCopyRoute: copyRoute,
              clip,
              onPasteRoute: (siteId) => clip && pasteRoute(siteId, clip.routes, clip.from),
              templates,
              onSaveTemplate: saveTemplate,
              onApplyTemplate: (siteId, t) => pasteRoute(siteId, t.routes, `template ${t.name}`),
              onDeleteTemplate: (id) => setTemplates((ts) => ts.filter((t) => t.id !== id)),
              groups,
              onGroup: joinGroup,
              onRenameGroup: renameGroup,
              onUngroup: ungroup,
              onProbe: (t) => void probe(t),
              whatIf,
              onWhatIf: toggleWhatIf,
              onAddNote: () => addNote(menu.flow),
              onDeleteNote: deleteNote,
              blocks,
              onAddBlock: () => newBlock(menu.flow),
              onLeaveBlock: leaveBlock,
              onEditBlock: editBlock,
            }}
            onAddRest={state.sites.some((s) => s.host === ANY_HOST) ? undefined : () => void addRest(menu.flow)}
            onPlace={(id) => (remember(), place(id, menu.flow))}
            onUnplace={(id) => (remember(), unplace(id), setSelected(null), setFocus(null))}
            onAddStep={(kind) => step(kind, menu.flow)}
            onOpen={(n) => pick(n)}
            onOpenEdge={(edge) => {
              const d = edge.data;
              if (d?.draftId) setSelected({ kind: "draft", id: d.draftId, at: `draft:${d.draftId}` });
              else if (d?.blockWire) setSelected({ kind: "wire", ...d.blockWire, at: menu.flow });
              else if (d?.siteId && d.edgeId) {
                setSelected({ kind: "cable", site: d.siteId, edge: d.edgeId, at: menu.flow });
                setFocus(`x:${d.siteId}:${d.edgeId}`);
              }
              else if (d?.siteId) setSelected({ kind: "site", id: d.siteId, at: `site:${d.siteId}` });
            }}
            onRemoveNode={(n) => {
              if (n.data.draft && n.data.inner) dropDraft(n.data.inner.id);
              else if (n.data.siteId && n.data.inner) {
                const site = siteOf(n.data.siteId);
                if (site) stage(removeStep(site, n.data.inner.id), `${site.host}: removed a step`);
              } else if (n.id.startsWith("t:local:")) {
                const r = routeEnd(n.id, state.sites);
                const site = r && siteOf(r.site);
                if (r && site) stage(removeStep(site, r.node), `${site.host}: removed a step`);
              }
            }}
            onRemoveEdge={(edge) => {
              const d = edge.data;
              if (d?.blockWire) {
                remember();
                dropBlockWire(d.blockWire.block, d.blockWire.wire);
              } else if (d?.draftId && d.draftKey) {
                remember();
                setDrafts((ds) => ds.map((x) => (x.id === d.draftId ? { ...x, outs: x.outs.filter((k) => k !== d.draftKey) } : x)));
              } else if (d?.siteId && d.edgeId) {
                const site = siteOf(d.siteId);
                if (site) stage(unwire(site, d.edgeId), `${site.host}: removed a cable`);
              }
            }}
            onFit={() => fitView({ padding: 0.15, maxZoom: 1, duration: 300 })}
            onTidy={tidy}
            onFullscreen={toggleFull}
            full={full}
          />
        )}

        {editing && !readOnly && siteOf(editing) && (
          <EditSite
            site={siteOf(editing)!}
            others={state.sites.filter((s) => s.id !== editing)}
            onClose={() => setEditing(null)}
            onSave={(next) => stage(next, `${next.host}: site settings`)}
            sub="Goes live when you press Save on the map."
            saveWord="Done"
          />
        )}

        <Timeline
          open={history}
          onClose={() => (setHistory(false), setPreview(null))}
          preview={preview}
          onPreview={(p) => {
            setPreview(p);
            setSelected(null);
            setFocus(null);
          }}
          blocked={pendingCount ? "Apply or discard your unapplied changes first." : null}
          onDone={flash}
          stamp={edgeState.sites.map((s) => `${s.id}@${s.version}`).join(",") + edgeState.services.length}
        />

        {/* every unsaved change, saved together: sites as one changeset, then the layout */}
        <div
          className={cn(
            "absolute bottom-5 z-[7] -translate-x-1/2 transition-[opacity,transform,left] duration-200",
            history ? "left-[calc(50%-200px)]" : "left-1/2",
            dirty || toast ? "opacity-100" : "pointer-events-none translate-y-2 opacity-0",
          )}
        >
          <div className="relative flex items-center gap-4 rounded-full bg-ink py-1.5 pr-1.5 pl-5 text-[14px] whitespace-nowrap text-white shadow-[0_12px_32px_rgba(17,17,17,0.2)]">
            {toast && !dirty ? (
              <span className="flex items-center gap-2 py-1.5 pr-3.5">
                <Check size={15} /> {toast}
              </span>
            ) : (
              <>
                <button type="button" className="link" aria-expanded={showLog} onClick={() => setShowLog((v) => !v)}>
                  {unsavedWords}
                </button>
                <button type="button" onClick={discard} className="text-white/60 transition-colors hover:text-white">
                  Discard
                </button>
                <button type="button" disabled={busy} aria-busy={busy} onClick={() => void save()} className="btn btn--accent h-8 rounded-full">
                  {busy ? "Saving…" : "Save"}
                </button>
                {toast && <span className="absolute -top-10 left-1/2 -translate-x-1/2 rounded-full bg-ink px-3 py-1.5 text-[12.5px]">{toast}</span>}
                {showLog && (
                  <ol className="absolute bottom-12 left-0 w-[340px] rounded-xl border border-line bg-bg py-2 whitespace-normal text-ink shadow-[0_16px_40px_rgba(17,17,17,0.1)]">
                    {[...log, ...(layoutDirty ? ["Positions, loose steps and what is on the map"] : [])].map((c, i) => (
                      <li key={i} className="flex gap-3 px-4 py-1.5 text-[13px]">
                        <span className="num w-4 text-muted">{i + 1}</span>
                        {c}
                      </li>
                    ))}
                  </ol>
                )}
                {problems.length > 0 && (
                  <ul role="alert" className="absolute bottom-12 left-0 w-[380px] rounded-xl border border-err/30 bg-bg px-4 py-3 text-[13px] whitespace-normal text-err shadow-[0_16px_40px_rgba(17,17,17,0.1)]">
                    <li className="mb-1 font-medium">The edge refused this change, nothing was applied</li>
                    {problems.map((p, i) => (
                      <li key={i}>· {p}</li>
                    ))}
                  </ul>
                )}
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

/* ---------------- popup contents ---------------- */

function Row({ label, sub, share, onRemove, onClick, readOnly }: { label: string; sub?: string; share?: string; onRemove?: () => void; onClick?: () => void; readOnly?: boolean }) {
  return (
    <li className="group flex items-center gap-2 rounded-lg px-2 py-1.5 transition-colors hover:bg-surface">
      <button type="button" onClick={onClick} className="min-w-0 flex-1 text-left">
        <span className="block truncate text-[13.5px] font-medium">{label}</span>
        {sub && <span className="block truncate text-[12px] text-muted">{sub}</span>}
      </button>
      {share && <span className="num shrink-0 text-[12.5px] text-ink-2">{share}</span>}
      {onRemove && !readOnly && (
        <button type="button" onClick={onRemove} aria-label={`Disconnect ${label}`} title="Disconnect" className="grid size-7 shrink-0 place-items-center rounded-md text-muted opacity-60 transition hover:bg-err-soft hover:text-err group-hover:opacity-100">
          <Unplug size={14} />
        </button>
      )}
    </li>
  );
}

const shareWord = (l: TopoLink) => (l.match ? "if header" : l.shadow ? `copy ${Math.round(l.share * 100)}%` : `${Math.round(l.share * 100)}%`);

function AddPicker({ label, options, onPick }: { label: string; options: { id: string; label: string }[]; onPick: (id: string) => void }) {
  const [v, setV] = useState("");
  if (options.length === 0) return null;
  return (
    <div className="field">
      <label htmlFor="topo-add">{label}</label>
      <div className="flex gap-2">
        <select id="topo-add" className="input min-w-0 flex-1" value={v} onChange={(e) => setV(e.target.value)}>
          <option value="">Choose…</option>
          {options.map((o) => (
            <option key={o.id} value={o.id}>
              {o.label}
            </option>
          ))}
        </select>
        <button type="button" className="btn btn--primary" disabled={!v} onClick={() => (onPick(v), setV(""))}>
          Connect
        </button>
      </div>
    </div>
  );
}

function SitePanel({
  site,
  links,
  targets,
  readOnly,
  onEdit,
  onAddStep,
  onOpenStep,
  onLink,
  onUnlink,
  onFocusTarget,
}: {
  site: ApiDomain;
  links: TopoLink[];
  targets: Map<string, Target>;
  readOnly: boolean;
  onEdit: () => void;
  onAddStep: (choice: StepChoice) => void;
  onOpenStep: (nodeId: string) => void;
  onLink: (key: string) => void;
  onUnlink: (key: string) => void;
  onFocusTarget: (key: string) => void;
}) {
  const err = (site.stats?.error_pct ?? 0) >= 2;
  const linked = new Set(links.map((l) => l.target));
  const free = [...targets.values()].filter((t) => (t.kind === "service" || t.kind === "address" || t.kind === "tunnel") && !linked.has(t.key));
  // The steps in front that the site's cable really leads through.
  const fed = fedBySite(site);
  const passed = frontOf(site).filter((id) => fed.has(id));
  const rest = site.host === ANY_HOST;
  return (
    <div className="flex flex-col gap-5">
      <div className="pr-8">
        <p className="label">{rest ? "Every host not on the list" : `Site ·${{ tunnel: "through a tunnel", direct: "from the internet", local: "on this network" }[site.access ?? "direct"]}`}</p>
        <h2 className="display mt-1 text-[20px] break-all">{siteName(site.host)}</h2>
        {rest && <p className="mt-1 text-[13px] text-muted">Requests no site answers for come here. Over HTTPS they only arrive through a tunnel or proxy that holds their certificate.</p>}
      </div>
      <div className="grid grid-cols-3 gap-2">
        <Stat label="req/s" value={fmtRps(site.stats?.rps ?? 0)} />
        <Stat label="p95" value={fmtMs(Math.round(site.stats?.p95_ms ?? 0))} />
        <Stat label="errors" value={fmtPct(site.stats?.error_pct ?? 0)} tone={err ? "text-err" : undefined} />
      </div>
      {!readOnly && (
        <div>
          <p className="mb-2 text-[14px] font-medium">Add a step</p>
          <StepGrid compact onAdd={onAddStep} />
        </div>
      )}
      <div>
        <p className="mb-2 text-[14px] font-medium">Every request passes</p>
        <ul className="-mx-2 flex flex-col">
          {passed.map((id) => {
            const n = site.routes.nodes.find((x) => x.id === id);
            if (!n) return null;
            return <Row key={id} label={stepLabel(n)} sub={n.state === "pass" ? "off · lets traffic through" : n.state === "block" ? "off · stops traffic" : "on"} onClick={() => onOpenStep(id)} />;
          })}
        </ul>
        {!passed.length && <p className="mt-1 text-[12.5px] text-muted">Add {rest ? "" : "HTTPS, "}a rate limit, a firewall… and it stands in front of every route.</p>}
      </div>
      <div>
        <p className="mb-2 text-[14px] font-medium">Sends traffic to</p>
        {links.length ? (
          <ul className="-mx-2 flex flex-col">
            {links.map((l) => {
              const t = targets.get(l.target);
              return <Row key={l.id} label={t?.label ?? l.target} sub={t?.sub} share={shareWord(l)} readOnly={readOnly} onClick={() => onFocusTarget(l.target)} onRemove={() => onUnlink(l.target)} />;
            })}
          </ul>
        ) : (
          <p className="text-[13px] text-muted">{rest ? "Nothing yet: those hosts are refused (421 unknown_host)." : "Nothing yet: visitors see the placeholder page."}</p>
        )}
      </div>
      {!readOnly && (
        <AddPicker
          label="Connect a service or tunnel"
          options={free.map((t) => ({ id: t.key, label: t.kind === "tunnel" ? `Tunnel ${t.label} · ${t.sub}` : `${t.label} · ${t.sub}` }))}
          onPick={onLink}
        />
      )}
      <div className="flex gap-2">
        {!readOnly && !rest && (
          <button type="button" className="btn btn--secondary" onClick={onEdit}>
            <Pencil size={14} /> Edit site
          </button>
        )}
        <Link href={`/sites/${site.id}`} className="btn btn--secondary">
          Site page
        </Link>
      </div>
    </div>
  );
}

function TargetPanel({
  target,
  links,
  sites,
  readOnly,
  onLink,
  onUnlink,
  onFocusSite,
  onForget,
}: {
  target: Target;
  links: TopoLink[];
  sites: ApiDomain[];
  readOnly: boolean;
  onLink: (siteId: string) => void;
  onUnlink: (siteId: string) => void;
  onFocusSite: (id: string) => void;
  onForget?: () => void;
}) {
  const host = new Map(sites.map((s) => [s.id, siteName(s.host)]));
  const users = new Set(links.map((l) => l.site));
  const connectable = target.kind === "service" || target.kind === "address" || target.kind === "tunnel";
  // Where ayana link dials: the edge's plain-HTTP visitor port, as it was started.
  const { data: sys } = useSystem();
  const http = sys?.config.http ?? "";
  const edgeAddr = !http ? "EDGE_ADDRESS" : http.startsWith(":") ? `127.0.0.1${http}` : http;
  const word = { service: "Service", address: "Address", tunnel: "Local tunnel", mock: "Fixed response", redirect: "Redirect", static: "Static files" }[target.kind];
  return (
    <div className="flex flex-col gap-5">
      <div className="pr-8">
        <p className="label">{word}</p>
        <h2 className={cn("display mt-1 text-[20px] break-all", target.health === "down" && "text-err")}>{target.label}</h2>
        <p className="mt-1 text-[13px] break-all text-muted">{target.sub}</p>
      </div>
      <div className="grid grid-cols-2 gap-2">
        <Stat label="sites use it" value={String(users.size)} />
        <Stat
          label="health"
          value={{ healthy: "Healthy", degraded: "Cut off", down: "Down", unknown: "Checking" }[target.health]}
          tone={target.health === "down" ? "text-err" : target.health === "degraded" ? "text-warn" : undefined}
        />
      </div>
      <div>
        <p className="mb-2 text-[14px] font-medium">Used by</p>
        {links.length ? (
          <ul className="-mx-2 flex flex-col">
            {links.map((l) => (
              <Row key={l.id} label={host.get(l.site) ?? l.site} share={shareWord(l)} readOnly={readOnly || !connectable} onClick={() => onFocusSite(l.site)} onRemove={() => onUnlink(l.site)} />
            ))}
          </ul>
        ) : (
          <p className="text-[13px] text-muted">No site sends traffic here yet.</p>
        )}
      </div>
      {!readOnly && connectable && <AddPicker label="Connect a site" options={sites.filter((s) => !users.has(s.id)).map((s) => ({ id: s.id, label: siteName(s.host) }))} onPick={onLink} />}
      {target.kind === "tunnel" && target.tunnelId && (
        <div className="flex flex-col gap-2 text-[13px] text-muted">
          <p>{target.health === "healthy" ? "Requests that reach this tunnel go to the app connected to it." : "Connect this tunnel with the command below; until then its requests fail with 502."}</p>
          <pre className="code whitespace-pre-wrap break-all">{`ayana link -edge ${edgeAddr} -token YOUR_TOKEN -tunnel ${target.tunnelId} -port 3000`}</pre>
          <div className="flex flex-wrap gap-2">
            <Link href="/tunnels" className="btn btn--secondary btn--sm">
              Tunnels page
            </Link>
            {!readOnly && onForget && users.size === 0 && (
              <button type="button" className="btn btn--quiet btn--sm text-err" onClick={onForget}>
                <Trash2 size={14} /> Remove from map
              </button>
            )}
          </div>
        </div>
      )}
      {target.serviceId && (
        <Link href={`/services?open=${target.serviceId}`} className="btn btn--secondary self-start">
          <Server size={15} /> Edit service
        </Link>
      )}
    </div>
  );
}

/* ---------------- right-click menu ---------------- */

function MenuItem({ icon: Icon, label, onClick, href, danger }: { icon: LucideIcon; label: string; onClick?: () => void; href?: string; danger?: boolean }) {
  const cls = cn("flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[13px] transition-colors", danger ? "text-err hover:bg-err-soft" : "hover:bg-surface");
  const inner = (
    <>
      <Icon size={14} strokeWidth={1.7} className={danger ? "" : "text-muted"} />
      {label}
    </>
  );
  return href ? (
    <Link href={href} className={cls}>
      {inner}
    </Link>
  ) : (
    <button type="button" className={cls} onClick={onClick}>
      {inner}
    </button>
  );
}

/** Pick a tunnel that exists (connected ones, tunnels on the map) or name a new one. */
function TunnelSection({ title, tunnels, onPick }: { title: string; tunnels: Target[]; onPick: (id: string) => void }) {
  const [id, setId] = useState("");
  const ok = tunnelIdRe.test(id.trim().toLowerCase());
  return (
    <>
      <p className="label px-2.5 pt-1 pb-1">{title}</p>
      {tunnels.map((t) => (
        <button key={t.key} type="button" className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[13px] transition-colors hover:bg-surface" onClick={() => onPick(t.tunnelId!)}>
          <Laptop size={14} strokeWidth={1.7} className={t.health === "healthy" ? "text-ok" : "text-muted"} />
          <span className="min-w-0 flex-1">
            <span className="block truncate">{t.label}</span>
            <span className="block truncate text-[11.5px] text-muted">{t.sub}</span>
          </span>
        </button>
      ))}
      <form
        className="flex items-center gap-1.5 px-1.5 pt-1 pb-1"
        onSubmit={(e) => {
          e.preventDefault();
          if (ok) onPick(id);
        }}
      >
        <input
          aria-label="New tunnel id"
          className="input h-8 min-w-0 flex-1 px-2 text-[12.5px]"
          placeholder={tunnels.length ? "or a new one: tun_budi" : "tun_budi"}
          value={id}
          onChange={(e) => setId(e.target.value)}
          onKeyDown={(e) => e.stopPropagation()}
        />
        <button type="submit" className="btn btn--secondary h-8 px-2.5 text-[12.5px]" disabled={!ok}>
          {tunnels.some((t) => t.tunnelId === id.trim().toLowerCase()) ? "Use" : "New"}
        </button>
      </form>
    </>
  );
}

/** Shown while several things are selected: how many, put them in a group, or let go. */
function SelectionBar({
  count,
  groups,
  onGroup,
  onJoin,
  onBlock,
  onClear,
}: {
  count: number;
  groups: TopoGroup[];
  onGroup: (name: string) => void;
  onJoin: (groupId: string) => void;
  /** put them in a new group block */
  onBlock?: () => void;
  onClear: () => void;
}) {
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState("");
  return (
    <div className="absolute top-4 left-1/2 z-[7] flex max-w-[calc(100%-2rem)] -translate-x-1/2 items-center gap-2 rounded-full bg-ink py-1.5 pr-1.5 pl-4 text-[13px] whitespace-nowrap text-white shadow-[0_12px_32px_rgba(17,17,17,0.2)]">
      <span className="num font-semibold">{count} selected</span>
      <span className="text-white/50">· drag one to move them all</span>
      {naming ? (
        <form
          className="flex items-center gap-1.5"
          onSubmit={(e) => {
            e.preventDefault();
            if (name.trim()) onGroup(name);
          }}
        >
          <input
            autoFocus
            aria-label="Group name"
            placeholder="Group name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => e.stopPropagation()}
            className="h-8 w-36 rounded-full bg-white/15 px-3 text-white outline-none placeholder:text-white/50"
          />
          <button type="submit" disabled={!name.trim()} className="btn h-8 rounded-full bg-white text-ink hover:bg-white/90">
            Group
          </button>
        </form>
      ) : (
        <>
          <button type="button" className="btn h-8 rounded-full bg-white/15 px-3 text-white hover:bg-white/25" onClick={() => setNaming(true)}>
            <Group size={14} /> Group
          </button>
          {onBlock && (
            <button type="button" className="btn h-8 rounded-full bg-white/15 px-3 text-white hover:bg-white/25" onClick={onBlock} title="A box that holds them and folds into one">
              <SquareDashed size={14} /> Group block
            </button>
          )}
          {groups.slice(0, 3).map((g) => (
            <button key={g.id} type="button" className="btn h-8 max-w-[140px] truncate rounded-full bg-white/15 px-3 text-white hover:bg-white/25" onClick={() => onJoin(g.id)} title={`Into ${g.name}`}>
              Into {g.name}
            </button>
          ))}
        </>
      )}
      <button type="button" aria-label="Clear the selection" className="grid size-8 place-items-center rounded-full text-white/70 hover:bg-white/15 hover:text-white" onClick={onClear}>
        <X size={15} />
      </button>
    </div>
  );
}

/** A one-line name field inside the menu: a new group, a template, a new group name. */
function NameForm({ placeholder, button, initial = "", onSubmit }: { placeholder: string; button: string; initial?: string; onSubmit: (name: string) => void }) {
  const [v, setV] = useState(initial);
  return (
    <form
      className="flex items-center gap-1.5 px-1.5 pt-1 pb-1"
      onSubmit={(e) => {
        e.preventDefault();
        if (v.trim()) onSubmit(v.trim());
      }}
    >
      <input aria-label={placeholder} className="input h-8 min-w-0 flex-1 px-2 text-[12.5px]" placeholder={placeholder} value={v} onChange={(e) => setV(e.target.value)} onKeyDown={(e) => e.stopPropagation()} />
      <button type="submit" className="btn btn--secondary h-8 px-2.5 text-[12.5px]" disabled={!v.trim()}>
        {button}
      </button>
    </form>
  );
}

/** What the right-click menu can do beyond adding and removing: tests, routes, groups, notes. */
type MenuMore = {
  onEditSite: (siteId: string) => void;
  onTest: (siteId: string) => void;
  onCopyRoute: (siteId: string) => void;
  clip: { from: string } | null;
  onPasteRoute: (siteId: string) => void;
  templates: RouteTemplate[];
  onSaveTemplate: (siteId: string, name: string) => void;
  onApplyTemplate: (siteId: string, t: RouteTemplate) => void;
  onDeleteTemplate: (id: string) => void;
  groups: TopoGroup[];
  onGroup: (canvasId: string, groupId: string | null, name?: string) => void;
  onRenameGroup: (id: string, name: string) => void;
  onUngroup: (id: string) => void;
  onProbe: (t: Target) => void;
  whatIf: Set<string>;
  onWhatIf: (key: string) => void;
  onAddNote: () => void;
  onDeleteNote: (id: string) => void;
  blocks: TopoBlock[];
  onAddBlock: () => void;
  onLeaveBlock: (canvasId: string) => void;
  onEditBlock: (id: string, op: BlockOp) => void;
};

/** "Take out of Group 2", for a step in a group block. */
function BlockLeave({ canvasId, more, run }: { canvasId: string; more: MenuMore; run: (f: () => void) => () => void }) {
  const b = more.blocks.find((x) => x.members.includes(canvasId));
  return b ? <MenuItem icon={SquareDashed} label={`Take out of ${b.name}`} onClick={run(() => more.onLeaveBlock(canvasId))} /> : null;
}

function GroupSection({ canvasId, more, run }: { canvasId: string; more: MenuMore; run: (f: () => void) => () => void }) {
  const inGroup = more.groups.find((g) => g.members.includes(canvasId));
  return (
    <>
      <p className="label px-2.5 pt-1 pb-1">Group</p>
      {inGroup ? (
        <MenuItem icon={Group} label={`Leave ${inGroup.name}`} onClick={run(() => more.onGroup(canvasId, null))} />
      ) : (
        <>
          {more.groups.map((g) => (
            <MenuItem key={g.id} icon={Group} label={`Into ${g.name}`} onClick={run(() => more.onGroup(canvasId, g.id))} />
          ))}
          <NameForm placeholder={more.groups.length ? "or a new group" : "New group, like Production"} button="New" onSubmit={(name) => run(() => more.onGroup(canvasId, null, name))()} />
        </>
      )}
    </>
  );
}

function ContextMenu({
  menu,
  box,
  more,
  onClose,
  tunnels,
  onTunnel,
  offMap,
  onAddRest,
  onPlace,
  onUnplace,
  onAddStep,
  onOpen,
  onOpenEdge,
  onRemoveNode,
  onRemoveEdge,
  onFit,
  onTidy,
  onFullscreen,
  full,
}: {
  menu: Menu;
  box: { w: number; h: number };
  more: MenuMore;
  onClose: () => void;
  tunnels: Target[];
  /** a tunnel picked or named; with a site, connect that site to it */
  onTunnel: (id: string, siteId?: string) => void;
  /** sites and destinations that exist but are not on the map */
  offMap: { sites: ApiDomain[]; targets: Target[] };
  /** make "Other sites" here; absent once the edge has it */
  onAddRest?: () => void;
  /** put one on the map (canvas id), where the menu was opened */
  onPlace: (canvasId: string) => void;
  /** take one off the map; it still exists on the edge */
  onUnplace: (canvasId: string) => void;
  onAddStep: (choice: StepChoice) => void;
  onOpen: (n: TopoNode) => void;
  onOpenEdge: (e: TopoEdge) => void;
  onRemoveNode: (n: TopoNode) => void;
  onRemoveEdge: (e: TopoEdge) => void;
  onFit: () => void;
  onTidy: () => void;
  onFullscreen: () => void;
  full: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [h, setH] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setH(el.offsetHeight));
    ro.observe(el);
    const away = (e: MouseEvent) => !el.contains(e.target as Node) && onClose();
    document.addEventListener("mousedown", away);
    return () => {
      ro.disconnect();
      document.removeEventListener("mousedown", away);
    };
  }, [onClose]);
  // The step picker opens inside the menu, wider, with every step grouped.
  const [picking, setPicking] = useState(false);
  const W = Math.min(picking ? 460 : 232, box.w - 16);
  const left = Math.max(8, Math.min(menu.x, box.w - W - 8));
  const top = Math.max(8, Math.min(menu.y, box.h - h - 8));
  const run = (f: () => void) => () => {
    f();
    onClose();
  };

  const on = menu.on;
  const node = on.kind === "node" ? on.node : undefined;
  const edge = on.kind === "edge" ? on.edge : undefined;
  const isStep = !!node && (node.data.role === "inner" || node.id.startsWith("t:local:"));
  const steps = <MenuItem icon={Plus} label={node ? "Add a loose step…" : "Add a step here…"} onClick={() => setPicking(true)} />;

  if (picking)
    return (
      <div
        ref={ref}
        role="menu"
        className="absolute z-30 overflow-y-auto overscroll-contain rounded-xl border border-line bg-bg p-2 shadow-[0_20px_48px_rgba(17,17,17,0.16)]"
        style={{ left, top, width: W, maxHeight: box.h - 16 }}
        onContextMenu={(e) => e.preventDefault()}
      >
        <button type="button" className="link mb-2 px-1 text-[12.5px] text-muted" onClick={() => setPicking(false)}>
          ← Back
        </button>
        <StepGrid compact onAdd={(c) => run(() => onAddStep(c))()} />
      </div>
    );

  return (
    <div
      ref={ref}
      role="menu"
      className="absolute z-30 overflow-y-auto overscroll-contain rounded-xl border border-line bg-bg p-1.5 shadow-[0_20px_48px_rgba(17,17,17,0.16)]"
      style={{ left, top, width: W, maxHeight: box.h - 16 }}
      onContextMenu={(e) => e.preventDefault()}
    >
      {on.kind === "pane" && (
        <>
          <MenuItem icon={StickyNote} label="Add a note here" onClick={run(more.onAddNote)} />
          <MenuItem icon={SquareDashed} label="Add a group block here" onClick={run(more.onAddBlock)} />
          <div className="my-1.5 h-px bg-line" />
          {steps}
          <div className="my-1.5 h-px bg-line" />
          <TunnelSection title="Local tunnel" tunnels={tunnels} onPick={(id) => (onTunnel(id), onClose())} />
          <div className="my-1.5 h-px bg-line" />
          {offMap.sites.length + offMap.targets.length > 0 && (
            <>
              <p className="label px-2.5 pt-1 pb-1">Add to map</p>
              <div className="max-h-[220px] overflow-y-auto">
                {offMap.sites.map((s) => (
                  <MenuItem key={s.id} icon={s.host === ANY_HOST ? Asterisk : Globe} label={siteName(s.host)} onClick={run(() => onPlace(`site:${s.id}`))} />
                ))}
                {offMap.targets.map((t) => (
                  <MenuItem key={t.key} icon={t.kind === "tunnel" ? Laptop : Server} label={t.kind === "tunnel" ? `Tunnel ${t.label}` : t.label} onClick={run(() => onPlace(`t:${t.key}`))} />
                ))}
              </div>
              <div className="my-1.5 h-px bg-line" />
            </>
          )}
          <MenuItem icon={Plus} label="Add a site" href="/sites/new" />
          {onAddRest && <MenuItem icon={Asterisk} label="Add “Other sites” here" onClick={run(onAddRest)} />}
          <MenuItem icon={Server} label="Add a service" href="/services/new" />
          <div className="my-1.5 h-px bg-line" />
          <MenuItem icon={Maximize2} label="Fit to screen" onClick={run(onFit)} />
          <MenuItem icon={WandSparkles} label="Tidy up the map" onClick={run(onTidy)} />
          <MenuItem icon={full ? Minimize : Maximize} label={full ? "Leave fullscreen" : "Fullscreen"} onClick={run(onFullscreen)} />
        </>
      )}
      {node?.data.role === "site" && (
        <>
          <MenuItem icon={Eye} label="Details" onClick={run(() => onOpen(node))} />
          {node.data.site!.host !== ANY_HOST && <MenuItem icon={Pencil} label="Edit site" onClick={run(() => more.onEditSite(node.data.site!.id))} />}
          <MenuItem icon={Send} label="Send a test request" onClick={run(() => more.onTest(node.data.site!.id))} />
          <div className="my-1.5 h-px bg-line" />
          {steps}
          <div className="my-1.5 h-px bg-line" />
          <TunnelSection title="Send to a tunnel" tunnels={tunnels} onPick={(id) => (onTunnel(id, node.data.site!.id), onClose())} />
          <div className="my-1.5 h-px bg-line" />
          <p className="label px-2.5 pt-1 pb-1">Route</p>
          <MenuItem icon={ClipboardCopy} label="Copy route" onClick={run(() => more.onCopyRoute(node.data.site!.id))} />
          {more.clip && more.clip.from !== siteName(node.data.site!.host) && (
            <MenuItem icon={ClipboardPaste} label={`Paste route of ${more.clip.from}`} onClick={run(() => more.onPasteRoute(node.data.site!.id))} />
          )}
          {more.templates.map((t) => (
            <div key={t.id} className="flex items-center">
              <MenuItem icon={ClipboardPaste} label={`Use ${t.name}`} onClick={run(() => more.onApplyTemplate(node.data.site!.id, t))} />
              <button type="button" aria-label={`Delete template ${t.name}`} title="Delete template" className="grid size-7 shrink-0 place-items-center rounded-md text-faint hover:bg-err-soft hover:text-err" onClick={run(() => more.onDeleteTemplate(t.id))}>
                <X size={13} />
              </button>
            </div>
          ))}
          <NameForm placeholder="Save as template" button="Save" onSubmit={(name) => run(() => more.onSaveTemplate(node.data.site!.id, name))()} />
          <div className="my-1.5 h-px bg-line" />
          <GroupSection canvasId={node.id} more={more} run={run} />
          <div className="my-1.5 h-px bg-line" />
          <MenuItem icon={ArrowUpRight} label="Site page" href={`/sites/${node.data.site!.id}`} />
          <MenuItem icon={EyeOff} label="Remove from map" onClick={run(() => onUnplace(node.id))} />
        </>
      )}
      {node && isStep && (
        <>
          <MenuItem icon={Pencil} label="Edit" onClick={run(() => onOpen(node))} />
          <BlockLeave canvasId={node.id} more={more} run={run} />
          <MenuItem icon={Trash2} label="Remove step" danger onClick={run(() => onRemoveNode(node))} />
        </>
      )}
      {node?.data.role === "block" && node.data.blockId && (
        <>
          <p className="label px-2.5 pt-1 pb-1">Group block name</p>
          <NameForm placeholder="Group block name" button="Rename" initial={node.data.label ?? ""} onSubmit={(name) => run(() => more.onEditBlock(node.data.blockId!, { rename: name }))()} />
          <MenuItem icon={node.data.collapsed ? ChevronDown : ChevronUp} label={node.data.collapsed ? "Open" : "Fold"} onClick={run(() => more.onEditBlock(node.data.blockId!, { toggle: true }))} />
          <MenuItem icon={SquareDashed} label="Remove the block (its steps stay)" onClick={run(() => more.onEditBlock(node.data.blockId!, { remove: true }))} />
        </>
      )}
      {node?.data.role === "target" && !isStep && (
        <>
          <MenuItem icon={Eye} label="Details" onClick={run(() => onOpen(node))} />
          {(node.data.target?.kind === "service" || node.data.target?.kind === "address") && (
            <MenuItem icon={PlugZap} label="Probe it now" onClick={run(() => more.onProbe(node.data.target!))} />
          )}
          {node.data.target && (
            <MenuItem
              icon={TriangleAlert}
              label={more.whatIf.has(node.data.target.key) ? "Back to how it is" : "What if it were down"}
              onClick={run(() => more.onWhatIf(node.data.target!.key))}
            />
          )}
          {node.data.target?.serviceId && <MenuItem icon={Pencil} label="Edit service" href={`/services?open=${node.data.target.serviceId}`} />}
          <div className="my-1.5 h-px bg-line" />
          <GroupSection canvasId={node.id} more={more} run={run} />
          <BlockLeave canvasId={node.id} more={more} run={run} />
          <div className="my-1.5 h-px bg-line" />
          {/* A destination a site on the map sends to stays drawn, so its cable has an end. */}
          {!(node.data.users ?? 0) && <MenuItem icon={EyeOff} label="Remove from map" onClick={run(() => onUnplace(node.id))} />}
        </>
      )}
      {node?.data.role === "visitors" && <MenuItem icon={Maximize2} label="Fit to screen" onClick={run(onFit)} />}
      {node?.data.role === "note" && node.data.noteId && <MenuItem icon={Trash2} label="Delete note" danger onClick={run(() => more.onDeleteNote(node.data.noteId!))} />}
      {node?.data.role === "frame" &&
        (node.data.groupId ? (
          <>
            <p className="label px-2.5 pt-1 pb-1">Group name</p>
            <NameForm placeholder="Group name" button="Rename" initial={node.data.label ?? ""} onSubmit={(name) => run(() => more.onRenameGroup(node.data.groupId!, name))()} />
            <MenuItem icon={Group} label="Ungroup" onClick={run(() => more.onUngroup(node.data.groupId!))} />
          </>
        ) : (
          <MenuItem icon={Maximize2} label="Fit to screen" onClick={run(onFit)} />
        ))}
      {edge && (
        <>
          {!edge.id.startsWith("v:") && <MenuItem icon={Eye} label="Details" onClick={run(() => onOpenEdge(edge))} />}
          {edge.id.startsWith("v:") ? (
            <MenuItem icon={Eye} label="Site details" onClick={run(() => onOpenEdge(edge))} />
          ) : (
            <MenuItem icon={Unplug} label="Remove cable" danger onClick={run(() => onRemoveEdge(edge))} />
          )}
        </>
      )}
    </div>
  );
}

export function TopologyView() {
  return (
    <ReactFlowProvider>
      <Inner />
    </ReactFlowProvider>
  );
}
