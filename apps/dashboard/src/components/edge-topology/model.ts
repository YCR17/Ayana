import type { ReactNode } from "react";
import type { Edge, Node } from "@xyflow/react";
import type { ApiDomain, ApiEdge, ApiEdgeState, ApiNode, ApiService } from "@/lib/api-types";

/*
  The edge-wide topology: every site on the left, every place traffic ends on the right
  (shared services, one-off addresses, local tunnels, fixed answers), and the cables between them.
  A service used by many sites is drawn once, with one cable per site: the many-to-many view.
  An expanded site also shows its route steps (splits, matches, copies) between the two.
*/

export type TargetKind = "service" | "address" | "tunnel" | "mock" | "redirect";

export interface Target {
  key: string;
  kind: TargetKind;
  label: string;
  sub: string;
  health: "healthy" | "degraded" | "down" | "unknown";
  serviceId?: string;
  address?: string;
  /** a local tunnel's id (ayana link -tunnel ID) */
  tunnelId?: string;
  tags: string[];
}

/**
 * Tunnels the map knows of: those connected right now (GET /v1/tunnels) and tunnels put on the
 * map before any site uses them. `known` false means the dashboard can't ask the edge.
 */
export type TunnelInfo = { linked: Map<string, string>; extra: string[]; known: boolean };

export const tunKey = (id: string) => `tun:${id.trim().toLowerCase()}`;

function tunnelTarget(id: string, t?: TunnelInfo): Target {
  const tid = id.trim().toLowerCase();
  const who = t?.linked.get(tid);
  return {
    key: tunKey(tid),
    kind: "tunnel",
    label: tid,
    sub: who ? `Connected by ${who}` : t?.known ? "Not connected" : "Local tunnel",
    health: who ? "healthy" : t?.known ? "down" : "unknown",
    tunnelId: tid,
    tags: [],
  };
}

/** One site reaching one target, however many steps it takes. */
export interface Link {
  id: string;
  site: string;
  target: string;
  /** share of the site's traffic, 0..1; 0 for header-matched routes */
  share: number;
  shadow: boolean;
  match?: string;
  /** weight on the splitter edge that leads straight to this target, when there is one */
  weight?: number;
}

const strip = (u: string) => u.replace(/^https?:\/\//i, "").replace(/\/$/, "");
export const addrKey = (a: string) => `addr:${strip(a).toLowerCase()}`;

export function targetKeyOf(site: ApiDomain, n: ApiNode): string | null {
  switch (n.kind) {
    case "upstream":
      return n.service_id ? `svc:${n.service_id}` : n.address ? addrKey(n.address) : null;
    // A local tunnel is shared like a service: every site that sends to tun_dev cables to one node.
    case "tunnel":
      return n.tunnel_id ? tunKey(n.tunnel_id) : `local:${site.id}:${n.id}`;
    // A fixed answer and a redirect belong to one site's route.
    case "mock":
    case "redirect":
      return `local:${site.id}:${n.id}`;
    default:
      return null;
  }
}

const isEnd = (k: ApiNode["kind"]) => k === "upstream" || k === "tunnel" || k === "mock" || k === "redirect";

export function serviceHealth(s: ApiService): Target["health"] {
  return s.breaker_open ? "degraded" : s.health === "healthy" ? "healthy" : s.health === "down" ? "down" : "unknown";
}

/** Every target and every link of an edge state. */
export function analyse(state: ApiEdgeState, tunnels?: TunnelInfo): { targets: Map<string, Target>; links: Link[] } {
  const targets = new Map<string, Target>();
  // Connected tunnels and tunnels put on the map show up even before a site uses them.
  if (tunnels) for (const id of new Set([...tunnels.linked.keys(), ...tunnels.extra])) targets.set(tunKey(id), tunnelTarget(id, tunnels));
  for (const s of state.services) {
    targets.set(`svc:${s.id}`, {
      key: `svc:${s.id}`,
      kind: "service",
      label: s.name,
      sub: strip(s.url),
      health: serviceHealth(s),
      serviceId: s.id,
      tags: s.tags ?? [],
    });
  }
  const links: Link[] = [];
  for (const site of state.sites) {
    const nodes = new Map(site.routes.nodes.map((n) => [n.id, n]));
    const out = (id: string) => site.routes.edges.filter((e) => e.from === id);
    const found = new Map<string, Link>();
    const seen = new Set<string>();
    const walk = (id: string, share: number, shadow: boolean, match: string | undefined, weight: number | undefined) => {
      const n = nodes.get(id);
      if (!n || seen.has(id + share + shadow + match)) return;
      seen.add(id + share + shadow + match);
      if (isEnd(n.kind)) {
        const key = targetKeyOf(site, n)!;
        if (!targets.has(key) && n.kind === "tunnel" && n.tunnel_id) targets.set(key, tunnelTarget(n.tunnel_id, tunnels));
        if (!targets.has(key)) {
          targets.set(key, {
            key,
            kind: n.kind === "upstream" ? "address" : (n.kind as TargetKind),
            label:
              n.kind === "upstream"
                ? strip(n.address ?? "").split("/")[0]
                : n.kind === "tunnel"
                  ? `Local tunnel · ${(n.tunnel_id ?? "").replace(/^tun_/, "")}`
                  : n.kind === "mock"
                    ? `Fixed ${n.mock_status ?? 200}`
                    : `Redirect ${n.redirect_code ?? 301}`,
            sub: n.kind === "upstream" ? (n.address ?? "") : n.kind === "redirect" ? strip(n.redirect_url ?? "") : `on ${site.host}`,
            health: n.kind === "upstream" ? "unknown" : "healthy",
            address: n.address,
            tags: [],
          });
        }
        const prev = found.get(key);
        if (prev) {
          prev.share = Math.min(1, prev.share + share);
          prev.weight = undefined;
        } else found.set(key, { id: `${site.id}→${key}`, site: site.id, target: key, share, shadow, match, weight });
        return;
      }
      const kids = out(id);
      for (const e of kids) {
        if (n.kind === "splitter") walk(e.to, share * ((e.weight ?? 0) / 100), shadow, match, e.weight);
        else if (n.kind === "mirror") walk(e.to, share * ((n.sample_rate_pct ?? 0) / 100), true, match, undefined);
        else if (n.kind === "match") walk(e.to, 0, shadow, `${n.header}: ${n.value}`, undefined);
        else walk(e.to, share, shadow, match, undefined);
      }
    };
    const router = site.routes.nodes.find((n) => n.kind === "router");
    if (router) for (const e of out(router.id)) walk(e.to, 1, false, undefined, undefined);
    links.push(...found.values());
  }
  return { targets, links };
}

/* ---------------- layout ---------------- */

export const SITE_W = 250;
const SITE_H = 92;
const INNER_X = SITE_W + 70;
const COL = 190;
const ROW = 62;
const GAP = 26;
const TARGET_H = 64;

export type TopoNodeData = {
  role: "site" | "target" | "inner" | "visitors" | "popup";
  /** popup: what it shows, and how to close it */
  content?: ReactNode;
  onClose?: () => void;
  bare?: boolean;
  /** popup: tallest it may be, in map units, so it fits the visible map (it scrolls inside) */
  maxH?: number;
  /** a loose step, not part of any site yet */
  draft?: boolean;
  /** visitors: requests a second across every site on screen */
  rps?: number;
  site?: ApiDomain;
  target?: Target;
  inner?: ApiNode;
  siteId?: string;
  expanded?: boolean;
  users?: number;
  dim?: boolean;
  hot?: boolean;
  changed?: "added" | "changed" | "removed";
  pending?: boolean;
  readOnly?: boolean;
};
/** Live numbers per route edge of one site, as GET /v1/domains/{id}/edges returns them. */
export type EdgeStatsMap = Record<string, Record<string, { rps: number; p95_ms: number; error_pct: number }>>;

export type TopoEdgeData = {
  rps: number;
  err: number;
  p95?: number;
  label?: string;
  shadow?: boolean;
  dim?: boolean;
  hot?: boolean;
  link?: Link;
  idle?: boolean;
  /** a cable inside an unfolded site: which site and which of its route edges */
  siteId?: string;
  edgeId?: string;
  weight?: number;
  fromSplit?: boolean;
  /** a cable out of a loose step, to a shared target */
  draftId?: string;
  draftKey?: string;
};
export type TopoNode = Node<TopoNodeData>;
export type TopoEdge = Edge<TopoEdgeData>;

/** Depth of each route step below the router, for laying an expanded site out in columns. */
function depths(site: ApiDomain): Map<string, number> {
  const out = new Map<string, number>();
  const router = site.routes.nodes.find((n) => n.kind === "router");
  if (!router) return out;
  const q: [string, number][] = [[router.id, 0]];
  while (q.length) {
    const [id, d] = q.shift()!;
    for (const e of site.routes.edges.filter((x) => x.from === id)) {
      if (out.has(e.to)) continue;
      out.set(e.to, d + 1);
      q.push([e.to, d + 1]);
    }
  }
  return out;
}

export function layout(
  state: ApiEdgeState,
  opts: {
    expanded: Set<string>;
    visibleSites: Set<string>;
    visibleTargets: Set<string>;
    focus: string | null;
    positions: Record<string, { x: number; y: number }>;
    changed?: Map<string, "added" | "changed" | "removed">;
    pending?: Set<string>;
    readOnly?: boolean;
    /** the step node picked in the popup, drawn lit */
    selected?: string;
    /** live numbers per cable, when the edge reports them */
    edgeStats?: EdgeStatsMap;
    /** sizes React Flow already measured, kept so nodes never blink while the map updates */
    measured?: Record<string, { width: number; height: number }>;
    /** steps on the map that no site uses yet */
    drafts?: Draft[];
    /** connected tunnels and tunnels on the map */
    tunnels?: TunnelInfo;
  },
): { nodes: TopoNode[]; edges: TopoEdge[] } {
  const out = layoutInner(state, opts);
  if (opts.measured) for (const n of out.nodes) if (opts.measured[n.id]) n.measured = opts.measured[n.id];
  return out;
}

const fmtRate = (r: number) => (r >= 100 ? `${Math.round(r)}/s` : r >= 10 ? `${r.toFixed(0)}/s` : `${r.toFixed(1)}/s`);

function layoutInner(state: ApiEdgeState, opts: Parameters<typeof layout>[1]): { nodes: TopoNode[]; edges: TopoEdge[] } {
  const { targets, links } = analyse(state, opts.tunnels);
  const sites = state.sites.filter((s) => opts.visibleSites.has(s.id));
  const nodes: TopoNode[] = [];
  const edges: TopoEdge[] = [];

  // Inner columns needed by the widest expanded site.
  let maxDepth = 0;
  const siteDepths = new Map<string, Map<string, number>>();
  for (const s of sites) {
    if (!opts.expanded.has(s.id)) continue;
    const ds = depths(s);
    siteDepths.set(s.id, ds);
    for (const [id, d] of ds) {
      const n = s.routes.nodes.find((x) => x.id === id);
      if (n && !isEnd(n.kind)) maxDepth = Math.max(maxDepth, d);
    }
  }
  const targetX = INNER_X + Math.max(1, maxDepth) * COL + 90;

  // Things with a place (dragged, or put there from the menu) stay exactly there. Anything
  // placed automatically moves down until it overlaps none of them and none placed before it,
  // so a new or tidied item never lands on top of another.
  const PAD = 16;
  const sizeOf = (id: string) =>
    opts.measured?.[id] ?? (id.startsWith("site:") ? { width: SITE_W, height: SITE_H } : id.startsWith("t:") ? { width: 236, height: TARGET_H } : { width: 180, height: 48 });
  const drawn = new Set<string>(["visitors"]);
  for (const s of sites) {
    drawn.add(`site:${s.id}`);
    for (const n of s.routes.nodes) if (!isEnd(n.kind) && n.kind !== "router") drawn.add(`in:${s.id}:${n.id}`);
  }
  for (const t of targets.values()) if (opts.visibleTargets.has(t.key)) drawn.add(`t:${t.key}`);
  for (const dr of opts.drafts ?? []) drawn.add(`draft:${dr.id}`);
  const taken: { x: number; y: number; w: number; h: number }[] = [];
  for (const [id, p] of Object.entries(opts.positions)) {
    if (!drawn.has(id)) continue;
    const { width, height } = sizeOf(id);
    taken.push({ x: p.x, y: p.y, w: width, h: height });
  }
  const free = (id: string, p: { x: number; y: number }) => {
    const { width: w, height: h } = sizeOf(id);
    const q = { ...p };
    for (let i = 0; i < 500; i++) {
      const hit = taken.find((r) => q.x < r.x + r.w + PAD && q.x + w + PAD > r.x && q.y < r.y + r.h + PAD && q.y + h + PAD > r.y);
      if (!hit) break;
      q.y = hit.y + hit.h + PAD;
    }
    taken.push({ x: q.x, y: q.y, w, h });
    return q;
  };
  const placeAt = (id: string, auto: { x: number; y: number }) => opts.positions[id] ?? free(id, auto);

  // Focus: the clicked node, its neighbours and the cables between them stay lit.
  const lit = new Set<string>();
  if (opts.focus) {
    lit.add(opts.focus);
    for (const l of links) {
      if (`site:${l.site}` === opts.focus || `t:${l.target}` === opts.focus) {
        lit.add(`site:${l.site}`);
        lit.add(`t:${l.target}`);
        lit.add(l.id);
      }
    }
  }
  const dimmed = (id: string) => !!opts.focus && !lit.has(id);

  // Sites, top to bottom.
  let y = 0;
  const siteY = new Map<string, number>();
  for (const s of sites) {
    const id = `site:${s.id}`;
    const ds = siteDepths.get(s.id);
    let h = SITE_H;
    if (ds) {
      const perCol = new Map<number, number>();
      for (const [nid, d] of ds) {
        const n = s.routes.nodes.find((x) => x.id === nid);
        if (n && !isEnd(n.kind)) perCol.set(d, (perCol.get(d) ?? 0) + 1);
      }
      h = Math.max(SITE_H, Math.max(0, ...perCol.values()) * ROW);
    }
    const auto = !opts.positions[id];
    const pos = placeAt(id, { x: 0, y: y + (h - SITE_H) / 2 });
    if (auto) y = Math.max(y, pos.y - (h - SITE_H) / 2); // pushed down: the next site follows on
    siteY.set(s.id, pos.y + SITE_H / 2);
    nodes.push({
      id,
      type: "site",
      position: pos,
      data: {
        role: "site",
        site: s,
        expanded: opts.expanded.has(s.id),
        dim: dimmed(id),
        hot: opts.focus === id,
        changed: opts.changed?.get(`site:${s.id}`),
        pending: opts.pending?.has(s.id),
        readOnly: opts.readOnly,
      },
    });

    // Route steps of an expanded site, in columns, centred on the site's row.
    if (ds) {
      const cols = new Map<number, string[]>();
      for (const [nid, d] of ds) {
        const n = s.routes.nodes.find((x) => x.id === nid);
        if (n && !isEnd(n.kind)) cols.set(d, [...(cols.get(d) ?? []), nid]);
      }
      for (const [d, ids] of cols) {
        ids.forEach((nid, i) => {
          const n = s.routes.nodes.find((x) => x.id === nid)!;
          const iid = `in:${s.id}:${nid}`;
          const top = pos.y + SITE_H / 2 - (ids.length * ROW) / 2 + i * ROW + 8;
          nodes.push({
            id: iid,
            type: "inner",
            position: placeAt(iid, { x: INNER_X + (d - 1) * COL, y: top }),
            data: { role: "inner", inner: n, siteId: s.id, dim: dimmed(id), hot: opts.selected === iid, readOnly: opts.readOnly },
          });
        });
      }
    }
    y += h + GAP;
  }

  // Targets, ordered by the sites that use them so cables cross as little as possible.
  const visibleLinks = links.filter((l) => opts.visibleSites.has(l.site) && opts.visibleTargets.has(l.target));
  const used = new Map<string, number[]>();
  for (const l of visibleLinks) used.set(l.target, [...(used.get(l.target) ?? []), siteY.get(l.site) ?? 0]);
  const shown = [...targets.values()].filter((t) => opts.visibleTargets.has(t.key));
  const bary = (t: Target) => {
    const ys = used.get(t.key);
    return ys?.length ? ys.reduce((a, b) => a + b, 0) / ys.length : Number.POSITIVE_INFINITY;
  };
  shown.sort((a, b) => bary(a) - bary(b) || a.label.localeCompare(b.label));
  let ty = 0;
  for (const t of shown) {
    const id = `t:${t.key}`;
    const want = Number.isFinite(bary(t)) ? bary(t) - TARGET_H / 2 : ty;
    const auto = !opts.positions[id];
    const pos = placeAt(id, { x: targetX, y: Math.max(ty, want) });
    const at = auto ? pos.y : Math.max(ty, want);
    nodes.push({
      id,
      type: "target",
      position: pos,
      data: {
        role: "target",
        target: t,
        users: visibleLinks.filter((l) => l.target === t.key).length,
        dim: dimmed(id),
        hot: opts.focus === id,
        changed: t.serviceId ? opts.changed?.get(`service:${t.serviceId}`) : undefined,
        readOnly: opts.readOnly,
      },
    });
    ty = at + TARGET_H + 14;
  }

  // Cables.
  const rpsOf = new Map(state.sites.map((s) => [s.id, s.stats?.rps ?? 0]));
  const errOf = new Map(state.sites.map((s) => [s.id, s.stats?.error_pct ?? 0]));
  for (const s of sites) {
    const siteRps = rpsOf.get(s.id) ?? 0;
    const err = errOf.get(s.id) ?? 0;
    if (opts.expanded.has(s.id)) {
      // The site's own route edges; the router is the site card, end steps are shared targets.
      const kinds = new Map(s.routes.nodes.map((n) => [n.id, n]));
      const router = s.routes.nodes.find((n) => n.kind === "router");
      const nodeId = (nid: string) => {
        const n = kinds.get(nid);
        if (!n) return null;
        if (n.id === router?.id) return `site:${s.id}`;
        if (isEnd(n.kind)) {
          const k = targetKeyOf(s, n)!;
          return opts.visibleTargets.has(k) ? `t:${k}` : null;
        }
        return `in:${s.id}:${n.id}`;
      };
      const share = shareMap(s);
      const live = opts.edgeStats?.[s.id];
      for (const e of s.routes.edges) {
        const from = nodeId(e.from);
        const to = nodeId(e.to);
        if (!from || !to) continue;
        const src = kinds.get(e.from);
        const shadow = src?.kind === "mirror";
        // Real numbers when the edge reports this cable; otherwise the site's traffic times its share.
        const st = live?.[e.id];
        const r = st ? st.rps : siteRps * (share.get(e.to) ?? 0);
        const eErr = st ? st.error_pct : err;
        const parts = [src?.kind === "splitter" ? `${e.weight ?? 0}%` : "", r > 0 ? fmtRate(r) : "", eErr >= 5 ? `${eErr.toFixed(0)}% err` : ""].filter(Boolean);
        edges.push({
          id: `x:${s.id}:${e.id}`,
          source: from,
          target: to,
          type: "topo",
          reconnectable: !opts.readOnly && !!src && forwards(src.kind) ? "target" : false,
          data: {
            rps: r,
            err: eErr,
            p95: st?.p95_ms,
            shadow,
            idle: r === 0,
            label: parts.join(" · ") || undefined,
            dim: dimmed(`site:${s.id}`),
            hot: opts.focus === `site:${s.id}` || opts.focus === `x:${s.id}:${e.id}`,
            siteId: s.id,
            edgeId: e.id,
            weight: e.weight,
            fromSplit: src?.kind === "splitter",
          },
        });
      }
    } else {
      for (const l of visibleLinks.filter((x) => x.site === s.id)) {
        const r = siteRps * l.share;
        edges.push({
          id: l.id,
          source: `site:${s.id}`,
          target: `t:${l.target}`,
          type: "topo",
          data: {
            rps: r,
            err,
            shadow: l.shadow,
            idle: r === 0,
            link: l,
            label: l.match ? `if ${l.match}` : l.shadow ? `copy ${Math.round(l.share * 100)}%` : l.share < 0.999 ? `${Math.round(l.share * 100)}%` : undefined,
            dim: dimmed(l.id),
            hot: lit.has(l.id) && !!opts.focus,
          },
        });
      }
    }
  }
  // Loose steps: on the map where they were put, connected to nothing until a cable says so.
  const bottom = Math.max(y, ty);
  (opts.drafts ?? []).forEach((dr, i) => {
    const id = `draft:${dr.id}`;
    nodes.push({
      id,
      type: "inner",
      position: placeAt(id, { x: INNER_X, y: bottom + 40 + i * 64 }),
      data: { role: "inner", inner: draftNode(dr), draft: true, hot: opts.selected === id, readOnly: opts.readOnly },
    });
    for (const key of dr.outs) {
      if (!opts.visibleTargets.has(key)) continue;
      edges.push({ id: `dx:${dr.id}:${key}`, source: id, target: `t:${key}`, type: "topo", data: { rps: 0, err: 0, idle: true, draftId: dr.id, draftKey: key } });
    }
  });

  // Where it all starts: visitors, with one cable into every site.
  if (sites.length) {
    const ys = [...siteY.values()];
    const mid = (Math.min(...ys) + Math.max(...ys)) / 2;
    const total = sites.reduce((a, s) => a + (rpsOf.get(s.id) ?? 0), 0);
    nodes.push({
      id: "visitors",
      type: "visitors",
      position: opts.positions.visitors ?? { x: -260, y: mid - 40 },
      draggable: true,
      data: { role: "visitors", rps: total, dim: !!opts.focus },
    });
    for (const s of sites) {
      const r = rpsOf.get(s.id) ?? 0;
      edges.push({
        id: `v:${s.id}`,
        source: "visitors",
        target: `site:${s.id}`,
        type: "topo",
        data: { rps: r, err: errOf.get(s.id) ?? 0, idle: r === 0, siteId: s.id, dim: dimmed(`site:${s.id}`), hot: opts.focus === `site:${s.id}` },
      });
    }
  }
  return { nodes, edges };
}

/** Share of the site's traffic arriving at each route node. */
function shareMap(site: ApiDomain): Map<string, number> {
  const m = new Map<string, number>();
  const nodes = new Map(site.routes.nodes.map((n) => [n.id, n]));
  const router = site.routes.nodes.find((n) => n.kind === "router");
  if (!router) return m;
  const go = (id: string, share: number, depth: number) => {
    if (depth > 32) return;
    m.set(id, Math.min(1, (m.get(id) ?? 0) + share));
    const n = nodes.get(id)!;
    for (const e of site.routes.edges.filter((x) => x.from === id)) {
      // Only requests that carry the header take a match branch: unknown, so drawn idle.
      const into = nodes.get(e.to)?.kind;
      const next =
        into === "match" || n.kind === "match"
          ? 0
          : n.kind === "splitter"
            ? share * ((e.weight ?? 0) / 100)
            : n.kind === "mirror"
              ? share * ((n.sample_rate_pct ?? 0) / 100)
              : share;
      go(e.to, next, depth + 1);
    }
  };
  go(router.id, 1, 0);
  return m;
}

/* ---------------- edits on one site's routes ---------------- */

const uid = (p: string) => `${p}-${Math.random().toString(36).slice(2, 8)}`;

function clone(d: ApiDomain): ApiDomain {
  return JSON.parse(JSON.stringify(d)) as ApiDomain;
}

function endNode(t: Target, x: number, y: number): ApiNode | null {
  if (t.kind === "service" && t.serviceId) return { id: uid("up"), kind: "upstream", service_id: t.serviceId, drain_timeout_sec: 30, x, y };
  if (t.kind === "address" && t.address) return { id: uid("up"), kind: "upstream", address: t.address, drain_timeout_sec: 30, x, y };
  if (t.kind === "tunnel" && t.tunnelId) return { id: uid("tunnel"), kind: "tunnel", tunnel_id: t.tunnelId, x, y };
  return null;
}

function evenWeights(edges: ApiEdge[]) {
  const each = Math.floor(100 / edges.length);
  edges.forEach((e, i) => (e.weight = i === edges.length - 1 ? 100 - each * (edges.length - 1) : each));
}

/**
 * Send part of a site's traffic to a target. No route yet: all of it. One target: split
 * evenly with the new one. A split already: join it, evenly.
 */
export function connect(site: ApiDomain, t: Target): { site: ApiDomain } | { error: string } {
  const d = clone(site);
  const router = d.routes.nodes.find((n) => n.kind === "router");
  if (!router) {
    d.routes.nodes.unshift({ id: "router", kind: "router", x: 0, y: 0 });
    return connect(d, t);
  }
  const maxX = Math.max(0, ...d.routes.nodes.map((n) => n.x));
  const node = endNode(t, maxX + 240, router.y);
  if (!node) return { error: "Only services and addresses can be connected here." };
  const main = d.routes.edges.filter((e) => e.from === router.id).map((e) => d.routes.nodes.find((n) => n.id === e.to)!).find((n) => n && n.kind !== "match" && n.kind !== "mirror");

  if (!main) {
    d.routes.nodes.push(node);
    d.routes.edges.push({ id: uid("e"), from: router.id, to: node.id });
    return { site: d };
  }
  if (main.kind === "splitter") {
    if (d.routes.edges.some((e) => e.from === main.id && targetKeyOf(d, d.routes.nodes.find((n) => n.id === e.to)!) === t.key)) return { error: `${site.host} already sends traffic to ${t.label}.` };
    node.x = main.x + 240;
    node.y = Math.max(...d.routes.nodes.filter((n) => d.routes.edges.some((e) => e.from === main.id && e.to === n.id)).map((n) => n.y)) + 110;
    d.routes.nodes.push(node);
    d.routes.edges.push({ id: uid("e"), from: main.id, to: node.id, weight: 0 });
    evenWeights(d.routes.edges.filter((e) => e.from === main.id));
    return { site: d };
  }
  if (main.kind === "upstream" || main.kind === "tunnel" || main.kind === "mock" || main.kind === "redirect") {
    if (targetKeyOf(d, main) === t.key) return { error: `${site.host} already sends all its traffic to ${t.label}.` };
    // Put a split where the single target was: old 50%, new 50%.
    const split: ApiNode = { id: uid("split"), kind: "splitter", x: main.x, y: main.y };
    main.x += 240;
    node.x = main.x;
    node.y = main.y + 110;
    const into = d.routes.edges.find((e) => e.from === router.id && e.to === main.id)!;
    into.to = split.id;
    d.routes.nodes.push(split, node);
    d.routes.edges.push({ id: uid("e"), from: split.id, to: main.id, weight: 50 }, { id: uid("e"), from: split.id, to: node.id, weight: 50 });
    return { site: d };
  }
  return { error: `${site.host} has a custom route here. Open its routes to connect ${t.label}.` };
}

/** Stop sending a site's traffic to a target; tidy splits and steps left with nothing to do. */
export function disconnect(site: ApiDomain, targetKey: string): ApiDomain {
  const d = clone(site);
  const drop = new Set(d.routes.nodes.filter((n) => isEnd(n.kind) && targetKeyOf(d, n) === targetKey).map((n) => n.id));
  const touched = new Set(d.routes.edges.filter((e) => drop.has(e.to)).map((e) => e.from));
  d.routes.nodes = d.routes.nodes.filter((n) => !drop.has(n.id));
  d.routes.edges = d.routes.edges.filter((e) => !drop.has(e.to));
  return tidy(d, touched);
}

/* ---------------- route steps, edited on the main map ---------------- */

export type StepKind = "splitter" | "match" | "mirror" | "chaos" | "mock" | "redirect" | "tunnel";

export const stepDefaults: Record<StepKind, Partial<ApiNode>> = {
  tunnel: { tunnel_id: "tun_dev" },
  splitter: {},
  match: { header: "X-Dev-Route", value: "dev" },
  mirror: { sample_rate_pct: 10 },
  chaos: { latency_ms: 800, error_rate_pct: 5, error_status: 503 },
  mock: { mock_status: 200, mock_body: `{ "ok": true }`, mock_content_type: "application/json" },
  redirect: { redirect_url: "https://", redirect_code: 301, keep_path: true },
};

export const stepWord: Record<StepKind, string> = {
  splitter: "a split",
  match: "a header match",
  mirror: "a shadow copy",
  chaos: "a fault",
  mock: "a fixed response",
  redirect: "a redirect",
  tunnel: "a local tunnel",
};

/**
 * A step put on the map but not connected yet. It belongs to no site until a cable is drawn to
 * it from a site or one of its steps; it may already have cables out to shared targets.
 */
export interface Draft {
  id: string;
  kind: StepKind;
  props: Partial<ApiNode>;
  /** target keys this step already sends to */
  outs: string[];
}

export function newDraft(kind: StepKind): Draft {
  return { id: uid("draft"), kind, props: { ...stepDefaults[kind] }, outs: [] };
}

/** The route node a draft becomes, for showing and editing it like any other step. */
export function draftNode(d: Draft): ApiNode {
  return { id: d.id, kind: d.kind, x: 0, y: 0, ...stepDefaults[d.kind], ...d.props };
}

/** Move a draft into a site's routes (with its cables out). The caller wires a cable into it. */
export function adoptDraft(site: ApiDomain, draft: Draft, targets: Map<string, Target>): { site: ApiDomain; nodeId: string } {
  const d = clone(site);
  const x = Math.max(0, ...d.routes.nodes.map((n) => n.x)) + 240;
  const y = Math.max(0, ...d.routes.nodes.map((n) => n.y)) + 110;
  const node: ApiNode = { ...draftNode(draft), id: uid(draft.kind === "splitter" ? "split" : draft.kind), x, y };
  d.routes.nodes.push(node);
  draft.outs.forEach((key, i) => {
    const t = targets.get(key);
    if (!t) return;
    let end = d.routes.nodes.find((n) => isEnd(n.kind) && targetKeyOf(d, n) === key);
    if (!end) {
      end = endNode(t, x + 240, y + i * 110) ?? undefined;
      if (!end) return;
      d.routes.nodes.push(end);
    }
    d.routes.edges.push({ id: uid("e"), from: node.id, to: end.id, weight: draft.kind === "splitter" ? 0 : undefined });
  });
  if (draft.kind === "splitter") {
    const outs = d.routes.edges.filter((e) => e.from === node.id);
    if (outs.length) evenWeights(outs);
  }
  return { site: d, nodeId: node.id };
}

/** Nodes that pass traffic on (and so can have cables leaving them). */
export const forwards = (k: ApiNode["kind"]) => k === "router" || k === "splitter" || k === "match" || k === "mirror" || k === "chaos";

const routerOf = (d: ApiDomain) => {
  let r = d.routes.nodes.find((n) => n.kind === "router");
  if (!r) {
    r = { id: "router", kind: "router", x: 0, y: 0 };
    d.routes.nodes.unshift(r);
  }
  return r;
};

/** The step everyday traffic takes: the router's child that is not a match or a copy. */
const mainOf = (d: ApiDomain, router: ApiNode) =>
  d.routes.edges
    .filter((e) => e.from === router.id)
    .map((e) => ({ e, n: d.routes.nodes.find((n) => n.id === e.to)! }))
    .find((x) => x.n && x.n.kind !== "match" && x.n.kind !== "mirror");

/**
 * Add a step to a site, where that kind of step belongs:
 * split and fault go in front of today's route; a header match and a shadow copy branch off
 * the router (the match answers with a fixed response until it is wired elsewhere); a fixed
 * response or a redirect takes everyday traffic.
 */
export function addStep(site: ApiDomain, kind: StepKind): { site: ApiDomain; nodeId: string } | { error: string } {
  const d = clone(site);
  const router = routerOf(d);
  const main = mainOf(d, router);
  const x = Math.max(0, ...d.routes.nodes.map((n) => n.x)) + 240;
  const node: ApiNode = { id: uid(kind === "splitter" ? "split" : kind), kind, x, y: router.y, ...stepDefaults[kind] };

  switch (kind) {
    case "splitter":
    case "chaos":
      if (kind === "splitter" && main?.n.kind === "splitter") return { error: `${site.host} already splits its traffic. Drag a cable from the split to add a branch.` };
      d.routes.nodes.push(node);
      if (main) {
        main.e.to = node.id;
        d.routes.edges.push({ id: uid("e"), from: node.id, to: main.n.id, weight: kind === "splitter" ? 100 : undefined });
      } else d.routes.edges.push({ id: uid("e"), from: router.id, to: node.id });
      return { site: d, nodeId: node.id };
    case "match": {
      const answer: ApiNode = { id: uid("mock"), kind: "mock", x: x + 240, y: router.y + 110, ...stepDefaults.mock };
      node.y = router.y + 110;
      d.routes.nodes.push(node, answer);
      d.routes.edges.push({ id: uid("e"), from: router.id, to: node.id }, { id: uid("e"), from: node.id, to: answer.id });
      return { site: d, nodeId: node.id };
    }
    case "mirror":
      node.y = router.y - 110;
      d.routes.nodes.push(node);
      d.routes.edges.push({ id: uid("e"), from: router.id, to: node.id });
      return { site: d, nodeId: node.id };
    case "mock":
    case "redirect":
      d.routes.nodes.push(node);
      if (main) {
        // The old everyday route stays only if something else still uses it.
        d.routes.edges = d.routes.edges.filter((e) => e !== main.e);
        d.routes.edges.push({ id: uid("e"), from: router.id, to: node.id });
        return { site: dropOrphans(d, new Set([main.n.id])), nodeId: node.id };
      }
      d.routes.edges.push({ id: uid("e"), from: router.id, to: node.id });
      return { site: d, nodeId: node.id };
    case "tunnel":
      // Tunnels are shared like services: connect the site to one (connect()), not a new step.
      return { error: "Connect the site to a tunnel from the tunnel list instead." };
  }
}

export function updateStep(site: ApiDomain, nodeId: string, patch: Partial<ApiNode>): ApiDomain {
  const d = clone(site);
  d.routes.nodes = d.routes.nodes.map((n) => (n.id === nodeId ? { ...n, ...patch } : n));
  return d;
}

/** Take a step out. A step with one way in and one way out is bridged, so traffic keeps flowing. */
export function removeStep(site: ApiDomain, nodeId: string): ApiDomain {
  const d = clone(site);
  const n = d.routes.nodes.find((x) => x.id === nodeId);
  if (!n || n.kind === "router") return d;
  const ins = d.routes.edges.filter((e) => e.to === nodeId);
  const outs = d.routes.edges.filter((e) => e.from === nodeId);
  const touched = new Set(ins.map((e) => e.from));
  if ((n.kind === "chaos" || n.kind === "splitter") && outs.length === 1 && ins.length === 1) {
    ins[0].to = outs[0].to;
    d.routes.edges = d.routes.edges.filter((e) => e !== outs[0]);
  } else {
    d.routes.edges = d.routes.edges.filter((e) => e.to !== nodeId && e.from !== nodeId);
  }
  d.routes.nodes = d.routes.nodes.filter((x) => x.id !== nodeId);
  return tidy(d, touched);
}

/**
 * Draw a cable inside a site: from the router or a step to another step of the same site or
 * to a shared target. A split gains a branch; the router behaves as connect(); a single-way
 * step (match, copy, fault) is re-pointed.
 */
export function wire(site: ApiDomain, fromId: string, to: { nodeId: string } | { target: Target }): { site: ApiDomain } | { error: string } {
  const d = clone(site);
  const from = d.routes.nodes.find((n) => n.id === fromId);
  if (!from || !forwards(from.kind)) return { error: "Cables leave the site or one of its steps." };
  let dest: ApiNode | undefined;
  if ("nodeId" in to) {
    dest = d.routes.nodes.find((n) => n.id === to.nodeId);
    if (!dest || dest.kind === "router" || dest.id === fromId) return { error: "That step can’t take traffic." };
    // No loops: the destination must not lead back to the source.
    const reaches = (a: string, b: string, seen = new Set<string>()): boolean =>
      a === b || (!seen.has(a) && (seen.add(a), d.routes.edges.filter((e) => e.from === a).some((e) => reaches(e.to, b, seen))));
    if (reaches(dest.id, fromId)) return { error: "That cable would make a loop." };
  } else {
    if (from.kind === "router") return connect(site, to.target);
    dest = d.routes.nodes.find((n) => isEnd(n.kind) && targetKeyOf(d, n) === to.target.key);
    if (!dest) {
      dest = endNode(to.target, from.x + 240, from.y) ?? undefined;
      if (!dest) return { error: "Only services and addresses can be connected here." };
      d.routes.nodes.push(dest);
    }
  }
  if (d.routes.edges.some((e) => e.from === fromId && e.to === dest!.id)) return { error: "That cable is already there." };
  if (from.kind === "mirror" && dest.kind !== "upstream" && dest.kind !== "tunnel")
    return { error: "A shadow copy goes to a service, an address or a local tunnel." };
  if (from.kind === "router") {
    // A site has one everyday route; matches and copies branch off beside it.
    const main = mainOf(d, from);
    if (main && dest.kind !== "match" && dest.kind !== "mirror")
      return { error: `${site.host} already has an everyday route. Drag the end of its cable onto this step to put it in the way.` };
    d.routes.edges.push({ id: uid("e"), from: fromId, to: dest.id });
  } else if (from.kind === "splitter") {
    d.routes.edges.push({ id: uid("e"), from: fromId, to: dest.id, weight: 0 });
    evenWeights(d.routes.edges.filter((e) => e.from === fromId));
  } else {
    const old = new Set(d.routes.edges.filter((e) => e.from === fromId).map((e) => e.to));
    d.routes.edges = d.routes.edges.filter((e) => e.from !== fromId);
    d.routes.edges.push({ id: uid("e"), from: fromId, to: dest.id });
    return { site: dropOrphans(d, old) };
  }
  return { site: d };
}

/**
 * Move the far end of a cable: drag it from abc-1 onto abc-2 and that branch now goes there,
 * keeping its weight. Whatever the old end was is removed if nothing else reaches it.
 */
export function reroute(site: ApiDomain, edgeId: string, to: { nodeId: string } | { target: Target }): { site: ApiDomain } | { error: string } {
  const d = clone(site);
  const e = d.routes.edges.find((x) => x.id === edgeId);
  if (!e) return { error: "That cable is gone." };
  let dest: ApiNode | undefined;
  if ("nodeId" in to) {
    dest = d.routes.nodes.find((n) => n.id === to.nodeId);
    if (!dest || dest.kind === "router" || dest.id === e.from) return { error: "That step can’t take traffic." };
    const reaches = (a: string, b: string, seen = new Set<string>()): boolean =>
      a === b || (!seen.has(a) && (seen.add(a), d.routes.edges.filter((x) => x.from === a).some((x) => reaches(x.to, b, seen))));
    if (reaches(dest.id, e.from)) return { error: "That cable would make a loop." };
  } else {
    dest = d.routes.nodes.find((n) => isEnd(n.kind) && targetKeyOf(d, n) === to.target.key);
    if (!dest) {
      const from = d.routes.nodes.find((n) => n.id === e.from)!;
      dest = endNode(to.target, from.x + 240, from.y) ?? undefined;
      if (!dest) return { error: "Only services and addresses can be connected here." };
      d.routes.nodes.push(dest);
    }
  }
  if (dest.id === e.to) return { site: d };
  if (d.routes.edges.some((x) => x !== e && x.from === e.from && x.to === dest!.id)) return { error: "That branch is already there." };
  if (d.routes.nodes.find((n) => n.id === e.from)?.kind === "mirror" && dest.kind !== "upstream" && dest.kind !== "tunnel")
    return { error: "A shadow copy goes to a service, an address or a local tunnel." };
  const old = e.to;
  e.to = dest.id;
  return { site: dropOrphans(d, new Set([old])) };
}

/** Remove one cable inside a site. */
export function unwire(site: ApiDomain, edgeId: string): ApiDomain {
  const d = clone(site);
  const e = d.routes.edges.find((x) => x.id === edgeId);
  if (!e) return d;
  d.routes.edges = d.routes.edges.filter((x) => x !== e);
  return tidy(dropOrphans(d, new Set([e.to])), new Set([e.from]));
}

export function setEdgeWeight(site: ApiDomain, edgeId: string, weight: number): ApiDomain {
  const d = clone(site);
  const e = d.routes.edges.find((x) => x.id === edgeId);
  if (!e) return d;
  const others = d.routes.edges.filter((x) => x.from === e.from && x !== e);
  const w = Math.max(0, Math.min(100, Math.round(weight)));
  e.weight = w;
  const rest = 100 - w;
  const sum = others.reduce((a, x) => a + (x.weight ?? 0), 0);
  let left = rest;
  others.forEach((x, i) => {
    const v = i === others.length - 1 ? left : sum ? Math.round(((x.weight ?? 0) / sum) * rest) : Math.floor(rest / others.length);
    x.weight = v;
    left -= v;
  });
  return d;
}

/** Steps and ends no cable reaches any more are removed. */
function dropOrphans(d: ApiDomain, candidates: Set<string>): ApiDomain {
  let again = true;
  while (again) {
    again = false;
    for (const id of [...candidates]) {
      const n = d.routes.nodes.find((x) => x.id === id);
      if (!n || n.kind === "router" || d.routes.edges.some((e) => e.to === id)) continue;
      d.routes.edges.filter((e) => e.from === id).forEach((e) => candidates.add(e.to));
      d.routes.edges = d.routes.edges.filter((e) => e.from !== id);
      d.routes.nodes = d.routes.nodes.filter((x) => x.id !== id);
      candidates.delete(id);
      again = true;
    }
  }
  return d;
}

function tidy(d: ApiDomain, touched: Set<string>): ApiDomain {
  // Steps that now lead nowhere go too, up the tree.
  let again = true;
  while (again) {
    again = false;
    for (const n of d.routes.nodes) {
      if (n.kind === "router" || isEnd(n.kind)) continue;
      if (!d.routes.edges.some((e) => e.from === n.id)) {
        d.routes.edges.filter((e) => e.to === n.id).forEach((e) => touched.add(e.from));
        d.routes.nodes = d.routes.nodes.filter((x) => x.id !== n.id);
        d.routes.edges = d.routes.edges.filter((e) => e.to !== n.id);
        again = true;
      }
    }
  }
  // A split with one way left is no split; the rest keep their proportions.
  for (const id of touched) {
    const n = d.routes.nodes.find((x) => x.id === id);
    if (n?.kind !== "splitter") continue;
    const outs = d.routes.edges.filter((e) => e.from === id);
    if (outs.length === 1) {
      const into = d.routes.edges.filter((e) => e.to === id);
      into.forEach((e) => (e.to = outs[0].to));
      d.routes.edges = d.routes.edges.filter((e) => e !== outs[0]);
      d.routes.nodes = d.routes.nodes.filter((x) => x.id !== id);
    } else if (outs.length > 1) {
      const sum = outs.reduce((a, e) => a + (e.weight ?? 0), 0);
      if (sum === 0) evenWeights(outs);
      else {
        let left = 100;
        outs.forEach((e, i) => {
          const w = i === outs.length - 1 ? left : Math.round(((e.weight ?? 0) / sum) * 100);
          e.weight = w;
          left -= w;
        });
      }
    }
  }
  return d;
}

/** Change how much of a split goes to one target; the others share the rest in proportion. */
export function setWeight(site: ApiDomain, targetKey: string, weight: number): ApiDomain | null {
  const d = clone(site);
  const end = d.routes.nodes.find((n) => isEnd(n.kind) && targetKeyOf(d, n) === targetKey);
  if (!end) return null;
  const into = d.routes.edges.find((e) => e.to === end.id);
  const split = into && d.routes.nodes.find((n) => n.id === into.from && n.kind === "splitter");
  if (!into || !split) return null;
  const others = d.routes.edges.filter((e) => e.from === split.id && e !== into);
  const w = Math.max(0, Math.min(100, Math.round(weight)));
  into.weight = w;
  const rest = 100 - w;
  const sum = others.reduce((a, e) => a + (e.weight ?? 0), 0);
  let left = rest;
  others.forEach((e, i) => {
    const v = i === others.length - 1 ? left : sum ? Math.round(((e.weight ?? 0) / sum) * rest) : Math.floor(rest / others.length);
    e.weight = v;
    left -= v;
  });
  return d;
}
