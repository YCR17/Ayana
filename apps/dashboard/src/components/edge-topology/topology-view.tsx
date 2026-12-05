"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { ReactFlow, ReactFlowProvider, useNodesInitialized, useReactFlow, type Connection, type Edge, type NodeChange } from "@xyflow/react";
import { ArrowUpRight, Check, Eye, EyeOff, Globe, History, Laptop, LayoutGrid, Maximize, Maximize2, Minimize, Pencil, Plus, Search, Server, Trash2, Unplug, X, type LucideIcon } from "lucide-react";
import type { ApiDomain } from "@/lib/api-types";
import { api, apiEnabled, type ApiError } from "@/lib/api";
import { applyChangeset, useEdgeState } from "@/lib/edge-ops";
import { cn, fmtMs, fmtPct, fmtRps } from "@/lib/format";
import { MotionToggle } from "@/components/ui/motion-toggle";
import {
  adoptDraft,
  analyse,
  connect,
  draftNode,
  newDraft,
  type Draft,
  disconnect,
  layout,
  removeStep,
  reroute,
  setEdgeWeight,
  stepWord,
  tunKey,
  unwire,
  updateStep,
  wire,
  type EdgeStatsMap,
  type Link as TopoLink,
  type StepKind,
  type Target,
  type TopoEdge,
  type TopoNode,
} from "./model";
import { topoEdgeTypes, topoNodeTypes, useTopoActions, useTopoMotion } from "./views";
import { Timeline, type Preview } from "./timeline";
import { loadLayout, saveLayout, type TopoLayout } from "@/lib/topo-layout";
import { useSystem } from "@/lib/system";
import { CablePanel, CheckGrid, CheckPanel, checkList, StepGrid, StepPanel, stepList, type Slot } from "./panels";

/** Where a popup hangs: a node on the map (it follows drags), or the point a cable was clicked. */
type Anchor = string | { x: number; y: number };

type Selected =
  | { kind: "site"; id: string; at: Anchor }
  | { kind: "target"; key: string; at: Anchor }
  | { kind: "step"; site: string; node: string; at: Anchor }
  | { kind: "draft"; id: string; at: Anchor }
  | { kind: "cable"; site: string; edge: string; at: Anchor }
  | { kind: "check"; site: string; slot: Slot; at: Anchor }
  | null;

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
  return n.kind === "mock" || n.kind === "redirect" || n.kind === "tunnel" ? `t:local:${site.id}:${nodeId}` : `in:${site.id}:${nodeId}`;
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
  const { fitView, getNode, getViewport, screenToFlowPosition } = useReactFlow<TopoNode, TopoEdge>();
  const live = useTopoMotion((s) => s.live);
  const toggleLive = useTopoMotion((s) => s.toggle);

  const firstSite = params.get("site");
  const [pending, setPending] = useState<Record<string, ApiDomain>>({});
  const [log, setLog] = useState<string[]>([]);
  const [positions, setPositions] = useState<Record<string, { x: number; y: number }>>({});
  const [dims, setDims] = useState<Record<string, { width: number; height: number }>>({});
  const [q, setQ] = useState("");
  const [tag, setTag] = useState<string | null>(null);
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
      })
      .catch(() => {})
      .finally(() => !stop && setLayoutReady(true));
    return () => {
      stop = true;
    };
  }, []);

  // What the canvas draws: a snapshot being looked at, or the edge with unapplied edits on top.
  const state = useMemo(
    () => (preview ? preview.snapshot.state : { sites: edgeState.sites.map((s) => pending[s.id] ?? s), services: edgeState.services }),
    [preview, edgeState, pending],
  );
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
  const edgeStats = useLiveEdgeStats(
    useMemo(() => state.sites.map((s) => s.id), [state.sites]),
    !preview,
  );

  const flash = useCallback((m: string) => {
    setToast(m);
    setTimeout(() => setToast(null), 3200);
  }, []);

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
  const place = (canvasId: string, at?: { x: number; y: number }) => {
    setPlaced((p) => {
      const now = p ?? everything;
      return now.includes(canvasId) ? now : [...now, canvasId];
    });
    if (at) setPositions((ps) => ({ ...ps, [canvasId]: at }));
  };
  const unplace = (canvasId: string) => setPlaced((p) => (p ?? everything).filter((x) => x !== canvasId));

  // Search and tag filter: matching sites show all their cables; matching services show who uses them.
  const tags = useMemo(() => [...new Set(state.services.flatMap((s) => s.tags ?? []))].sort(), [state.services]);
  const { visibleSites, visibleTargets } = useMemo(() => {
    const term = q.trim().toLowerCase();
    if (!term && !tag) return { visibleSites: onMap.sites, visibleTargets: onMap.targets };
    const tHit = (t: Target) => (!tag || t.tags.includes(tag)) && (!term || t.label.toLowerCase().includes(term) || t.sub.toLowerCase().includes(term));
    const sHit = new Set(!tag && term ? state.sites.filter((s) => onMap.sites.has(s.id) && s.host.includes(term)).map((s) => s.id) : []);
    const vt = new Set([...targets.values()].filter((t) => onMap.targets.has(t.key) && tHit(t)).map((t) => t.key));
    const vs = new Set(sHit);
    for (const l of links) {
      if (vt.has(l.target) && onMap.sites.has(l.site)) vs.add(l.site);
      if (sHit.has(l.site)) vt.add(l.target);
    }
    return { visibleSites: vs, visibleTargets: vt };
  }, [q, tag, state.sites, targets, links, onMap]);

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
      }),
    [state, everySite, visibleSites, visibleTargets, focus, positions, changed, pending, readOnly, selectedNode, edgeStats, preview, dims, stepDrafts, tunnels],
  );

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
  const stage = (next: ApiDomain, what: string) => {
    setPending((p) => ({ ...p, [next.id]: next }));
    setLog((l) => [...l, what]);
    setProblems([]);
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
    if (isNew) {
      const dr: Draft = { ...newDraft("tunnel"), props: { tunnel_id: id } };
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
  };

  /** A cable drawn on the map: from a site, one of its steps or a loose step, to a step or a target. */
  const onConnect = (c: Connection) => {
    if (!c.source || !c.target) return;
    const dest = destOf(c.target);
    if (!dest) return;

    // Out of a loose step: only to shared services and addresses, kept until the step joins a site.
    if (c.source.startsWith("draft:")) {
      const dr = drafts.find((x) => x.id === c.source!.slice(6));
      if (!dr) return;
      if (!("target" in dest.to) || (dest.to.target.kind !== "service" && dest.to.target.kind !== "address" && dest.to.target.kind !== "tunnel"))
        return flash("A loose step can send to a service, an address or a tunnel. Connect a site to it first to wire it to other steps.");
      const key = dest.to.target.key;
      if (dr.kind !== "splitter" && dr.outs.length) setDrafts((ds) => ds.map((x) => (x.id === dr.id ? { ...x, outs: [key] } : x)));
      else if (!dr.outs.includes(key)) setDrafts((ds) => ds.map((x) => (x.id === dr.id ? { ...x, outs: [...x.outs, key] } : x)));
      return;
    }

    const from = routeEnd(c.source, state.sites);
    const site = from && siteOf(from.site);
    if (!from || !site) return;
    if (dest.site && dest.site !== from.site) return flash("Steps belong to one site. Connect to a shared service instead.");
    if (dest.draft) {
      const a = adoptDraft(site, dest.draft, targets);
      const res = wire(a.site, from.node, { nodeId: a.nodeId });
      if ("error" in res) return flash(res.error); // the step stays loose
      joined(dest.draft, res.site, a.nodeId);
      return stage(res.site, `${site.host}: connected ${stepWord[dest.draft.kind]}`);
    }
    const res = wire(site, from.node, dest.to);
    if ("error" in res) return flash(res.error);
    stage(res.site, "target" in dest.to ? `${site.host} → ${dest.to.target.label}` : `${site.host}: new cable`);
  };

  /** The far end of a cable dragged onto something else: abc-1 → abc-2, or onto a loose step. */
  const onReconnect = (old: Edge, c: Connection) => {
    const d = (old as TopoEdge).data;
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
  const step = (kind: StepKind, at?: { x: number; y: number }, near?: string) => {
    const dr = newDraft(kind);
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

  const dropDraft = (id: string) => {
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
      openCheck: (site, slot) => {
        setHistory(false);
        setSelected({ kind: "check", site, slot, at: `site:${site}` });
        setFocus(`site:${site}`);
      },
      openSteps: (site) => {
        setHistory(false);
        setSelected({ kind: "site", id: site, at: `site:${site}` });
        setFocus(`site:${site}`);
      },
    });
  }, []);

  // Keys: F fullscreen, Escape closes, Delete removes the selected step or cable.
  const keyRef = useRef<(e: KeyboardEvent) => void>(() => {});
  useEffect(() => {
    keyRef.current = (e: KeyboardEvent) => {
      if (typing(e.target) || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key.toLowerCase() === "f") {
        e.preventDefault();
        toggleFull();
      } else if (e.key === "Escape") {
        setSelected(null);
        setFocus(null);
        setMenu(null);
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

  const onNodesChange = (changes: NodeChange<TopoNode>[]) => {
    const moved: Record<string, { x: number; y: number }> = {};
    const sized: Record<string, { width: number; height: number }> = {};
    for (const c of changes) {
      // The popup moves on its own and is not part of the saved layout.
      if (c.type === "position" && c.position && c.id === "popup") setPopupAt({ key: popupKey, pos: c.position, manual: true });
      else if (c.type === "position" && c.position) moved[c.id] = c.position;
      if (c.type === "dimensions" && c.dimensions) sized[c.id] = c.dimensions;
    }
    if (Object.keys(moved).length) setPositions((p) => ({ ...p, ...moved }));
    // Keep what React Flow measured, so redrawn nodes never hide while they are measured again.
    if (Object.keys(sized).length) setDims((d) => ({ ...d, ...sized }));
  };

  // Anything that differs from what is saved: routes and checks, positions, loose steps, what is on the map.
  const sameList = (a?: string[] | null, b?: string[] | null) => JSON.stringify([...(a ?? [])].sort()) === JSON.stringify([...(b ?? [])].sort());
  const layoutDirty =
    !samePositions(positions, saved.positions) || JSON.stringify(drafts) !== JSON.stringify(saved.drafts) || (placed !== null && !sameList(placed, saved.placed));

  /** Save: changed sites go to the edge as one changeset, then the layout is stored. */
  const save = async () => {
    setBusy(true);
    setProblems([]);
    try {
      const sites = Object.values(pending);
      if (sites.length) await applyChangeset(sites, log.join("; ").slice(0, 240) || "Topology edit");
      const layout: TopoLayout = { positions, drafts, ...(placed ? { placed } : {}) };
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
    setSelected(null);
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
        setFocus(`site:${local.site}`);
        return;
      }
      setSelected({ kind: "target", key: n.data.target!.key, at: n.id });
      setFocus(n.id);
    } else if (n.data.draft && n.data.inner) {
      setSelected({ kind: "draft", id: n.data.inner.id, at: n.id });
      setFocus(null);
    } else if (n.data.siteId && n.data.inner) {
      setSelected({ kind: "step", site: n.data.siteId, node: n.data.inner.id, at: n.id });
      setFocus(`site:${n.data.siteId}`);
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
  const ownerSite = sel?.kind === "step" || sel?.kind === "cable" || sel?.kind === "check" ? siteOf(sel.site) : undefined;
  const selStep = sel?.kind === "step" ? ownerSite?.routes.nodes.find((n) => n.id === sel.node) : undefined;
  const selCable = sel?.kind === "cable" ? ownerSite?.routes.edges.find((e) => e.id === sel.edge) : undefined;
  const selDraft = sel?.kind === "draft" ? drafts.find((x) => x.id === sel.id) : undefined;
  const backToSite = (id: string) => setSelected({ kind: "site", id, at: `site:${id}` });

  // The selected thing's details, shown in a popup that is itself a node on the map.
  const popupKey = sel ? `${sel.kind}:${"id" in sel ? sel.id : ""}${"key" in sel ? sel.key : ""}${"node" in sel ? sel.node : ""}${"edge" in sel ? sel.edge : ""}${"slot" in sel ? sel.slot : ""}` : "";
  const popupContent: React.ReactNode =
    sel?.kind === "check" && ownerSite ? (
      <CheckPanel
        key={`check:${sel.site}:${sel.slot}`}
        site={ownerSite}
        services={state.services}
        slot={sel.slot}
        readOnly={readOnly}
        onChange={(pipeline, what) => stage({ ...ownerSite, pipeline }, `${ownerSite.host}: ${what}`)}
        onClose={() => backToSite(ownerSite.id)}
      />
    ) : selSite ? (
      <SitePanel
        site={selSite}
        links={links.filter((l) => l.site === selSite.id)}
        targets={targets}
        readOnly={readOnly}
        onAddStep={(kind) => step(kind, undefined, `site:${selSite.id}`)}
        onCheck={(slot) => useTopoActions.getState().openCheck(selSite.id, slot)}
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
  const flowNodes: TopoNode[] =
    sel && popupContent
      ? [
          ...nodes,
          {
            id: "popup",
            type: "popup",
            position: popupPos,
            dragHandle: ".popup-drag",
            selectable: false,
            connectable: false,
            zIndex: 1000,
            measured: dims.popup,
            data: { role: "popup", content: popupContent, onClose: clear, bare: sel.kind === "check", maxH: popupMaxH() },
          },
        ]
      : nodes;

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
        {tags.length > 0 && (
          <div className="seg" role="group" aria-label="Filter by service tag">
            <button type="button" aria-pressed={!tag} onClick={() => setTag(null)}>
              All
            </button>
            {tags.slice(0, 5).map((t) => (
              <button key={t} type="button" aria-pressed={tag === t} onClick={() => setTag(tag === t ? null : t)}>
                {t}
              </button>
            ))}
          </div>
        )}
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
      </header>

      {/* The map. Fullscreen takes this alone; clip, not hidden, so focusing never scrolls it sideways. */}
      <div ref={canvas} className="relative min-h-0 flex-1 overflow-clip bg-bg">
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
            edges={edges}
            nodeTypes={topoNodeTypes}
            edgeTypes={topoEdgeTypes}
            onNodesChange={onNodesChange}
            onConnect={onConnect}
            onReconnect={onReconnect}
            edgesReconnectable={!readOnly}
            isValidConnection={(c) =>
              !readOnly &&
              !!c.source &&
              !!c.target &&
              c.source !== c.target &&
              (c.source.startsWith("site:") || c.source.startsWith("in:") || c.source.startsWith("draft:")) &&
              (c.target.startsWith("t:") || c.target.startsWith("in:") || c.target.startsWith("draft:"))
            }
            onNodeClick={(_, n) => n.data.role !== "popup" && (setMenu(null), pick(n))}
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
              } else if (edge.id.startsWith("v:") && d?.siteId) {
                setSelected({ kind: "site", id: d.siteId, at: `site:${d.siteId}` });
                setFocus(`site:${d.siteId}`);
              } else if (d?.siteId && d.edgeId) {
                setSelected({ kind: "cable", site: d.siteId, edge: d.edgeId, at: screenToFlowPosition({ x: e.clientX, y: e.clientY }) });
                setFocus(`site:${d.siteId}`);
              }
            }}
            onPaneClick={() => (setMenu(null), clear())}
            fitView
            fitViewOptions={{ padding: 0.15, maxZoom: 1 }}
            nodesConnectable={!readOnly}
            deleteKeyCode={null}
            minZoom={0.15}
            maxZoom={1.6}
            proOptions={{ hideAttribution: true }}
          />
        )}

        {/* canvas tools */}
        <div className="absolute right-4 bottom-4 z-[5] flex items-center gap-1 rounded-xl bg-bg/90 p-1 shadow-[0_6px_20px_rgba(17,17,17,0.08)] backdrop-blur md:right-16">
          <button type="button" className="btn btn--quiet size-9 px-0" title="Tidy the layout" aria-label="Tidy the layout" onClick={() => (setPositions({}), (fitted.current = ""))}>
            <LayoutGrid size={15} />
          </button>
          <button type="button" className="btn btn--quiet size-9 px-0" title="Fit to screen" aria-label="Fit to screen" onClick={() => fitView({ padding: 0.15, maxZoom: 1, duration: 300 })}>
            <Maximize2 size={15} />
          </button>
          <MotionToggle running={live} onToggle={toggleLive} />
          <button type="button" className="btn btn--quiet size-9 px-0" aria-label={full ? "Leave fullscreen (F)" : "Fullscreen (F)"} title={full ? "Leave fullscreen · F" : "Fullscreen · F"} onClick={toggleFull}>
            {full ? <Minimize size={15} /> : <Maximize size={15} />}
          </button>
        </div>

        {/* a picture of how to read it */}
        <div className="pointer-events-none absolute bottom-4 left-4 z-[5] hidden items-center gap-4 rounded-xl bg-bg/90 px-3.5 py-2 text-[12px] text-muted shadow-[0_6px_20px_rgba(17,17,17,0.06)] backdrop-blur md:left-6 lg:flex">
          <span className="flex items-center gap-2">
            <svg width="30" height="8" aria-hidden>
              <path d="M1 4H29" stroke="#b5b5b0" strokeWidth="4" strokeLinecap="round" />
            </svg>
            busier
          </span>
          <span className="flex items-center gap-2">
            <svg width="30" height="8" aria-hidden>
              <path d="M1 4H29" stroke="#b5b5b0" strokeWidth="1.5" strokeDasharray="4 5" />
            </svg>
            copy
          </span>
          <span className="flex items-center gap-2">
            <svg width="30" height="8" aria-hidden>
              <path d="M1 4H29" stroke="var(--err)" strokeWidth="2.5" strokeLinecap="round" />
            </svg>
            5%+ errors
          </span>
          {!readOnly && <span>Drag between dots to connect · drag a cable’s end to move it</span>}
        </div>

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

        {menu && !readOnly && (
          <ContextMenu
            menu={menu}
            box={box}
            onClose={() => setMenu(null)}
            tunnels={[...targets.values()].filter((t) => t.kind === "tunnel" && t.tunnelId)}
            onTunnel={(id, siteId) => pickTunnel(id, siteId, menu.flow)}
            offMap={offMap}
            onPlace={(id) => place(id, menu.flow)}
            onUnplace={(id) => (unplace(id), setSelected(null), setFocus(null))}
            onAddStep={(kind) => step(kind, menu.flow)}
            onOpen={(n) => pick(n)}
            onOpenEdge={(edge) => {
              const d = edge.data;
              if (d?.draftId) setSelected({ kind: "draft", id: d.draftId, at: `draft:${d.draftId}` });
              else if (d?.siteId && d.edgeId) setSelected({ kind: "cable", site: d.siteId, edge: d.edgeId, at: menu.flow });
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
              if (d?.draftId && d.draftKey) setDrafts((ds) => ds.map((x) => (x.id === d.draftId ? { ...x, outs: x.outs.filter((k) => k !== d.draftKey) } : x)));
              else if (d?.siteId && d.edgeId) {
                const site = siteOf(d.siteId);
                if (site) stage(unwire(site, d.edgeId), `${site.host}: removed a cable`);
              }
            }}
            onCheck={(siteId, slot) => useTopoActions.getState().openCheck(siteId, slot)}
            onFit={() => fitView({ padding: 0.15, maxZoom: 1, duration: 300 })}
            onTidy={() => (setPositions({}), (fitted.current = ""))}
            onFullscreen={toggleFull}
            full={full}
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
                <button type="button" disabled={busy} onClick={() => void save()} className="btn btn--accent h-8 rounded-full">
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
  onAddStep,
  onCheck,
  onLink,
  onUnlink,
  onFocusTarget,
}: {
  site: ApiDomain;
  links: TopoLink[];
  targets: Map<string, Target>;
  readOnly: boolean;
  onAddStep: (kind: StepKind) => void;
  onCheck: (slot: Slot) => void;
  onLink: (key: string) => void;
  onUnlink: (key: string) => void;
  onFocusTarget: (key: string) => void;
}) {
  const err = (site.stats?.error_pct ?? 0) >= 2;
  const linked = new Set(links.map((l) => l.target));
  const free = [...targets.values()].filter((t) => (t.kind === "service" || t.kind === "address" || t.kind === "tunnel") && !linked.has(t.key));
  return (
    <div className="flex flex-col gap-5">
      <div className="pr-8">
        <p className="label">Site · {{ tunnel: "through a tunnel", direct: "from the internet", local: "on this network" }[site.access ?? "direct"]}</p>
        <h2 className="display mt-1 text-[20px] break-all">{site.host}</h2>
      </div>
      <div className="grid grid-cols-3 gap-2">
        <Stat label="req/s" value={fmtRps(site.stats?.rps ?? 0)} />
        <Stat label="p95" value={fmtMs(Math.round(site.stats?.p95_ms ?? 0))} />
        <Stat label="errors" value={fmtPct(site.stats?.error_pct ?? 0)} tone={err ? "text-err" : undefined} />
      </div>
      {!readOnly && (
        <div>
          <p className="mb-2 text-[14px] font-medium">Add a step</p>
          <StepGrid onAdd={onAddStep} />
        </div>
      )}
      <div>
        <p className="mb-2 text-[14px] font-medium">Checks, in order</p>
        <CheckGrid site={site} onCheck={onCheck} />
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
          <p className="text-[13px] text-muted">Nothing yet: visitors see the placeholder page.</p>
        )}
      </div>
      {!readOnly && (
        <AddPicker
          label="Connect a service or tunnel"
          options={free.map((t) => ({ id: t.key, label: t.kind === "tunnel" ? `Tunnel ${t.label} · ${t.sub}` : `${t.label} · ${t.sub}` }))}
          onPick={onLink}
        />
      )}
      <Link href={`/sites/${site.id}`} className="btn btn--secondary self-start">
        Site page
      </Link>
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
  const host = new Map(sites.map((s) => [s.id, s.host]));
  const users = new Set(links.map((l) => l.site));
  const connectable = target.kind === "service" || target.kind === "address" || target.kind === "tunnel";
  // Where ayana link dials: the edge's plain-HTTP visitor port, as it was started.
  const { data: sys } = useSystem();
  const http = sys?.config.http ?? "";
  const edgeAddr = !http ? "EDGE_ADDRESS" : http.startsWith(":") ? `127.0.0.1${http}` : http;
  const word = { service: "Service", address: "Address", tunnel: "Local tunnel", mock: "Fixed response", redirect: "Redirect" }[target.kind];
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
      {!readOnly && connectable && <AddPicker label="Connect a site" options={sites.filter((s) => !users.has(s.id)).map((s) => ({ id: s.id, label: s.host }))} onPick={onLink} />}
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

function ContextMenu({
  menu,
  box,
  onClose,
  tunnels,
  onTunnel,
  offMap,
  onPlace,
  onUnplace,
  onAddStep,
  onOpen,
  onOpenEdge,
  onRemoveNode,
  onRemoveEdge,
  onCheck,
  onFit,
  onTidy,
  onFullscreen,
  full,
}: {
  menu: Menu;
  box: { w: number; h: number };
  onClose: () => void;
  tunnels: Target[];
  /** a tunnel picked or named; with a site, connect that site to it */
  onTunnel: (id: string, siteId?: string) => void;
  /** sites and destinations that exist but are not on the map */
  offMap: { sites: ApiDomain[]; targets: Target[] };
  /** put one on the map (canvas id), where the menu was opened */
  onPlace: (canvasId: string) => void;
  /** take one off the map; it still exists on the edge */
  onUnplace: (canvasId: string) => void;
  onAddStep: (kind: StepKind) => void;
  onOpen: (n: TopoNode) => void;
  onOpenEdge: (e: TopoEdge) => void;
  onRemoveNode: (n: TopoNode) => void;
  onRemoveEdge: (e: TopoEdge) => void;
  onCheck: (siteId: string, slot: Slot) => void;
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
  const W = 232;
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
  const steps = (
    <>
      <p className="label px-2.5 pt-1 pb-1">{node ? "Add a loose step here" : "Add a step here"}</p>
      {stepList.map((s) => (
        <MenuItem key={s.kind} icon={s.icon} label={s.word} onClick={run(() => onAddStep(s.kind))} />
      ))}
    </>
  );

  return (
    <div ref={ref} role="menu" className="absolute z-30 rounded-xl border border-line bg-bg p-1.5 shadow-[0_20px_48px_rgba(17,17,17,0.16)]" style={{ left, top, width: W }} onContextMenu={(e) => e.preventDefault()}>
      {on.kind === "pane" && (
        <>
          {steps}
          <div className="my-1.5 h-px bg-line" />
          <TunnelSection title="Local tunnel" tunnels={tunnels} onPick={(id) => (onTunnel(id), onClose())} />
          <div className="my-1.5 h-px bg-line" />
          {offMap.sites.length + offMap.targets.length > 0 && (
            <>
              <p className="label px-2.5 pt-1 pb-1">Add to map</p>
              <div className="max-h-[220px] overflow-y-auto">
                {offMap.sites.map((s) => (
                  <MenuItem key={s.id} icon={Globe} label={s.host} onClick={run(() => onPlace(`site:${s.id}`))} />
                ))}
                {offMap.targets.map((t) => (
                  <MenuItem key={t.key} icon={t.kind === "tunnel" ? Laptop : Server} label={t.kind === "tunnel" ? `Tunnel ${t.label}` : t.label} onClick={run(() => onPlace(`t:${t.key}`))} />
                ))}
              </div>
              <div className="my-1.5 h-px bg-line" />
            </>
          )}
          <MenuItem icon={Plus} label="Add a site" href="/sites/new" />
          <MenuItem icon={Server} label="Add a service" href="/services/new" />
          <div className="my-1.5 h-px bg-line" />
          <MenuItem icon={Maximize2} label="Fit to screen" onClick={run(onFit)} />
          <MenuItem icon={LayoutGrid} label="Tidy the layout" onClick={run(onTidy)} />
          <MenuItem icon={full ? Minimize : Maximize} label={full ? "Leave fullscreen" : "Fullscreen"} onClick={run(onFullscreen)} />
        </>
      )}
      {node?.data.role === "site" && (
        <>
          <MenuItem icon={Eye} label="Details" onClick={run(() => onOpen(node))} />
          <p className="label px-2.5 pt-2 pb-1">Checks</p>
          <div className="grid grid-cols-7 gap-1 px-1.5 pb-1">
            {checkList.map((c) => (
              <button key={c.slot} type="button" title={c.word} aria-label={c.word} onClick={run(() => onCheck(node.data.site!.id, c.slot))} className="grid size-7 place-items-center rounded-md text-muted hover:bg-surface hover:text-ink">
                <c.icon size={14} strokeWidth={1.7} />
              </button>
            ))}
          </div>
          <div className="my-1.5 h-px bg-line" />
          {steps}
          <div className="my-1.5 h-px bg-line" />
          <TunnelSection title="Send to a tunnel" tunnels={tunnels} onPick={(id) => (onTunnel(id, node.data.site!.id), onClose())} />
          <div className="my-1.5 h-px bg-line" />
          <MenuItem icon={ArrowUpRight} label="Site page" href={`/sites/${node.data.site!.id}`} />
          <MenuItem icon={EyeOff} label="Remove from map" onClick={run(() => onUnplace(node.id))} />
        </>
      )}
      {node && isStep && (
        <>
          <MenuItem icon={Pencil} label="Edit" onClick={run(() => onOpen(node))} />
          <MenuItem icon={Trash2} label="Remove step" danger onClick={run(() => onRemoveNode(node))} />
        </>
      )}
      {node?.data.role === "target" && !isStep && (
        <>
          <MenuItem icon={Eye} label="Details" onClick={run(() => onOpen(node))} />
          {node.data.target?.serviceId && <MenuItem icon={Pencil} label="Edit service" href={`/services?open=${node.data.target.serviceId}`} />}
          {/* A destination a site on the map sends to stays drawn, so its cable has an end. */}
          {!(node.data.users ?? 0) && <MenuItem icon={EyeOff} label="Remove from map" onClick={run(() => onUnplace(node.id))} />}
        </>
      )}
      {node?.data.role === "visitors" && <MenuItem icon={Maximize2} label="Fit to screen" onClick={run(onFit)} />}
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
