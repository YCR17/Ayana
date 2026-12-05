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
      kids.forEach((e, i) => {
        if (n.kind === "splitter") walk(e.to, share * ((e.weight ?? 0) / 100), shadow, match, e.weight);
        else if (n.kind === "mirror") walk(e.to, share * ((n.sample_rate_pct ?? 0) / 100), true, match, undefined);
        else if (n.kind === "match") walk(e.to, 0, shadow, matchLabel(n), undefined);
        // Backups wait; a balancer shares evenly; past a maintenance page only listed addresses go.
        else if (n.kind === "failover") walk(e.to, i === 0 ? share : 0, shadow, match, undefined);
        else if (n.kind === "balance") walk(e.to, share / kids.length, shadow, match, undefined);
        else if (n.kind === "maintenance") walk(e.to, 0, shadow, match, undefined);
        else walk(e.to, share, shadow, match, undefined);
      });
    };
    const router = site.routes.nodes.find((n) => n.kind === "router");
    if (router) for (const e of out(router.id)) walk(e.to, 1, false, undefined, undefined);
    links.push(...found.values());
  }
  return { targets, links };
}

/* ---------------- layout ---------------- */

export const SITE_W = 250;
const SITE_H = 118; // the site card: header, check cable, numbers (views.tsx)
const INNER_X = SITE_W + 70;
const COL = 190;
const ROW = 62;
const GAP = 26;
const TARGET_H = 64;

export type TopoNodeData = {
  role: "site" | "target" | "inner" | "visitors" | "popup" | "frame" | "note";
  /** a step that leads nowhere, or another problem worth seeing on the map itself */
  warn?: string;
  /** frame: the name on a group or host frame; note: the text */
  label?: string;
  /** frame: a group you made (editable) or a host in the infrastructure view (not) */
  groupId?: string;
  /** note: its id in the layout */
  noteId?: string;
  /** target: the result of the last probe from the map, shown for a while */
  probe?: { ok: boolean; text: string };
  /** target: pretended down for a what-if */
  whatIf?: boolean;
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
  /** where it leads is down (red), cut off by its breaker (amber), or a tunnel nobody holds (grey) */
  status?: "down" | "degraded" | "offline";
  /** part of the path being shown (a request, a test request) */
  trail?: boolean;
  /** what-if: the share it would carry, as a label, while a target is pretended down */
  whatIf?: boolean;
};

/** A request's way across one site, to light on the map; `upto` plays it cable by cable. */
export type Trail = { site: string; edges: string[]; upto?: number };
export type TopoNode = Node<TopoNodeData>;
export type TopoEdge = Edge<TopoEdgeData>;

/** Depth of each route step below the router, for laying an expanded site out in columns. */
function depths(site: ApiDomain): Map<string, number> {
  const out = new Map<string, number>();
  const router = site.routes.nodes.find((n) => n.kind === "router");
  if (!router) return out;
  const q: [string, number][] = [[router.id, 0]];
  const visit = () => {
    while (q.length) {
      const [id, d] = q.shift()!;
      for (const e of site.routes.edges.filter((x) => x.from === id)) {
        if (out.has(e.to)) continue;
        out.set(e.to, d + 1);
        q.push([e.to, d + 1]);
      }
    }
  };
  visit();
  // Steps whose cable in was removed stay on the map, not connected, with what comes after them,
  // so a cable can be drawn to them again.
  for (const n of site.routes.nodes) {
    if (n.kind === "router" || isEnd(n.kind) || out.has(n.id)) continue;
    if (site.routes.edges.some((e) => e.to === n.id)) continue;
    out.set(n.id, 1);
    q.push([n.id, 1]);
    visit();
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
    /** a request's path to light; everything else fades */
    trail?: Trail | null;
    /** destinations pretended down: their share moves to the other branches */
    whatIf?: Set<string>;
    /** infrastructure view: destinations grouped by the machine or network they run on */
    infra?: boolean;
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

  // Focus: a picked site lights itself, everything it sends to and every cable between. A picked
  // step, cable or destination lights only the path through it (fp): from the site, through it,
  // to where it ends. Everything else fades.
  const fp = focusPath(sites, opts.focus);
  const focusAt = opts.focus;
  const lit = new Set<string>();
  if (focusAt && !fp) {
    lit.add(focusAt);
    for (const l of links) {
      if (`site:${l.site}` === focusAt || `t:${l.target}` === focusAt) {
        lit.add(`site:${l.site}`);
        lit.add(`t:${l.target}`);
        lit.add(l.id);
      }
    }
  }
  const dimmed = (id: string) => (fp ? !fp.canvas.has(id) : !!focusAt && !lit.has(id));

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
            data: { role: "inner", inner: n, siteId: s.id, dim: fp ? dimmed(iid) : dimmed(id), hot: opts.selected === iid || opts.focus === iid, readOnly: opts.readOnly, warn: stepWarning(s, n) },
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
  const targetData = (t: Target, id: string): TopoNodeData => ({
    role: "target",
    target: t,
    users: visibleLinks.filter((l) => l.target === t.key).length,
    dim: dimmed(id),
    hot: opts.focus === id,
    changed: t.serviceId ? opts.changed?.get(`service:${t.serviceId}`) : undefined,
    readOnly: opts.readOnly,
    whatIf: opts.whatIf?.has(t.key),
  });
  let ty = 0;
  if (opts.infra) {
    // Infrastructure view: destinations stacked by where they run, each machine in a frame.
    const groups = new Map<string, Target[]>();
    for (const t of shown) groups.set(hostGroup(t), [...(groups.get(hostGroup(t)) ?? []), t]);
    for (const [host, ts] of [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      const top = ty;
      ty += 34;
      for (const t of ts) {
        nodes.push({ id: `t:${t.key}`, type: "target", position: { x: targetX, y: ty }, data: targetData(t, `t:${t.key}`) });
        ty += TARGET_H + 14;
      }
      nodes.push({
        id: `frame:host:${host}`,
        type: "frame",
        position: { x: targetX - 18, y: top },
        draggable: false,
        selectable: false,
        zIndex: -1,
        style: { width: 236 + 36, height: ty - top + 4 },
        data: { role: "frame", label: host },
      });
      ty += 30;
    }
  } else {
    for (const t of shown) {
      const id = `t:${t.key}`;
      const want = Number.isFinite(bary(t)) ? bary(t) - TARGET_H / 2 : ty;
      const auto = !opts.positions[id];
      const pos = placeAt(id, { x: targetX, y: Math.max(ty, want) });
      const at = auto ? pos.y : Math.max(ty, want);
      nodes.push({ id, type: "target", position: pos, data: targetData(t, id) });
      ty = at + TARGET_H + 14;
    }
  }

  // Cables.
  const trailNodes = new Set<string>(opts.trail ? ["visitors", `site:${opts.trail.site}`] : []);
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
      const share = shareMap(s, opts.whatIf);
      // A what-if touches this site: show where its traffic would go, not where it goes now.
      const guess = !!opts.whatIf?.size && s.routes.nodes.some((n) => isEnd(n.kind) && opts.whatIf!.has(targetKeyOf(s, n) ?? ""));
      const live = guess ? undefined : opts.edgeStats?.[s.id];
      const onTrail = opts.trail?.site === s.id ? new Set(opts.trail.edges.slice(0, opts.trail.upto ?? opts.trail.edges.length)) : null;
      for (const e of s.routes.edges) {
        const from = nodeId(e.from);
        const to = nodeId(e.to);
        if (!from || !to) continue;
        const src = kinds.get(e.from);
        const dest = kinds.get(e.to);
        const shadow = src?.kind === "mirror";
        // Real numbers when the edge reports this cable; otherwise the site's traffic times its share.
        const st = live?.[e.id];
        const r = st ? st.rps : siteRps * (share.get(e.to) ?? 0);
        const eErr = st ? st.error_pct : err;
        // A failover's cables are its order: main, then backups.
        const order = src?.kind === "failover" ? s.routes.edges.filter((x) => x.from === src.id).indexOf(e) : -1;
        const parts = [
          src?.kind === "splitter" ? `${e.weight ?? 0}%` : order === 0 ? "main" : order > 0 ? `backup ${order}` : "",
          r > 0 ? `${guess ? "≈ " : ""}${fmtRate(r)}` : "",
          eErr >= 5 ? `${eErr.toFixed(0)}% err` : "",
        ].filter(Boolean);
        // Where it leads is down, cut off, or a tunnel nobody holds: say so on the cable itself.
        const t = dest && isEnd(dest.kind) ? targets.get(targetKeyOf(s, dest) ?? "") : undefined;
        const status: TopoEdgeData["status"] = !t
          ? undefined
          : opts.whatIf?.has(t.key)
            ? "down"
            : t.health === "down"
              ? t.kind === "tunnel"
                ? "offline"
                : "down"
              : t.health === "degraded"
                ? "degraded"
                : undefined;
        const trail = !!onTrail?.has(e.id);
        if (trail) {
          trailNodes.add(from);
          trailNodes.add(to);
        }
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
            dim: opts.trail ? !trail : fp ? !fp.edges.has(`${s.id}:${e.id}`) : dimmed(`site:${s.id}`),
            hot: trail || (fp ? fp.edges.has(`${s.id}:${e.id}`) : opts.focus === `site:${s.id}`),
            siteId: s.id,
            edgeId: e.id,
            weight: e.weight,
            fromSplit: src?.kind === "splitter",
            status,
            trail,
            whatIf: guess,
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
      // Every path starts with the visitors: they stay lit while a path or a site is picked.
      data: { role: "visitors", rps: total, dim: !!opts.focus && !(fp ? fp.canvas.has("visitors") : opts.focus.startsWith("site:")) },
    });
    for (const s of sites) {
      const r = rpsOf.get(s.id) ?? 0;
      edges.push({
        id: `v:${s.id}`,
        source: "visitors",
        target: `site:${s.id}`,
        type: "topo",
        data: {
          rps: r,
          err: errOf.get(s.id) ?? 0,
          idle: r === 0,
          siteId: s.id,
          dim: opts.trail ? opts.trail.site !== s.id : dimmed(`site:${s.id}`),
          hot: opts.trail ? opts.trail.site === s.id : fp ? fp.canvas.has(`site:${s.id}`) : opts.focus === `site:${s.id}`,
        },
      });
    }
  }
  // A path is being shown: everything off it fades.
  if (opts.trail) for (const n of nodes) if (n.data.role !== "frame") n.data = { ...n.data, dim: !trailNodes.has(n.id) };
  return { nodes, edges };
}

/**
 * The path through a picked step ("in:SITE:NODE"), cable ("x:SITE:EDGE") or destination
 * ("t:KEY"): every cable from the site card to it, and from it to where it ends, with the
 * boxes they join. edges holds "SITE:EDGE", canvas the canvas ids. null for anything else (a
 * site lights all of its routes, nothing picked lights everything).
 */
export function focusPath(sites: ApiDomain[], focus: string | null | undefined): { edges: Set<string>; canvas: Set<string> } | null {
  if (!focus || !(focus.startsWith("in:") || focus.startsWith("x:") || focus.startsWith("t:"))) return null;
  const edges = new Set<string>();
  const canvas = new Set<string>([focus]);
  for (const s of sites) {
    const nodes = new Map(s.routes.nodes.map((n) => [n.id, n]));
    const canvasOf = (id: string) => {
      const n = nodes.get(id);
      if (!n) return null;
      if (n.kind === "router") return `site:${s.id}`;
      if (isEnd(n.kind)) return `t:${targetKeyOf(s, n)}`;
      return `in:${s.id}:${n.id}`;
    };
    const take = (e: ApiEdge) => {
      edges.add(`${s.id}:${e.id}`);
      for (const id of [e.from, e.to]) {
        const c = canvasOf(id);
        if (c) canvas.add(c);
      }
    };
    // Back to the router, and on to the ends.
    const back = (id: string, seen = new Set<string>()) => {
      if (seen.has(id)) return;
      seen.add(id);
      for (const e of s.routes.edges.filter((x) => x.to === id)) {
        take(e);
        back(e.from, seen);
      }
    };
    const fwd = (id: string, seen = new Set<string>()) => {
      if (seen.has(id)) return;
      seen.add(id);
      for (const e of s.routes.edges.filter((x) => x.from === id)) {
        take(e);
        fwd(e.to, seen);
      }
    };
    if (focus.startsWith(`in:${s.id}:`)) {
      const id = focus.slice(`in:${s.id}:`.length);
      back(id);
      fwd(id);
    } else if (focus.startsWith(`x:${s.id}:`)) {
      const e = s.routes.edges.find((x) => x.id === focus.slice(`x:${s.id}:`.length));
      if (e) {
        take(e);
        back(e.from);
        fwd(e.to);
      }
    } else if (focus.startsWith("t:")) {
      for (const n of s.routes.nodes) if (isEnd(n.kind) && `t:${targetKeyOf(s, n)}` === focus) back(n.id);
    }
  }
  if (edges.size) canvas.add("visitors");
  return { edges, canvas };
}

/** What is wrong with a step, worth saying on the map itself. */
function stepWarning(site: ApiDomain, n: ApiNode): string | undefined {
  const outs = site.routes.edges.filter((e) => e.from === n.id);
  if (n.kind !== "router" && !site.routes.edges.some((e) => e.to === n.id)) return "not connected: draw a cable to it";
  if (n.kind === "maintenance") return outs.length ? undefined : "everyone sees the page";
  if (forwards(n.kind) && n.kind !== "router" && outs.length === 0) return n.kind === "mirror" ? "copies to nothing" : "sends nowhere";
  if (n.kind === "failover" && outs.length === 1) return "add a backup cable";
  if (n.kind === "balance" && outs.length === 1) return "add a second cable";
  if (n.kind === "login" && !n.has_login && !n.login_password) return "set a password";
  if (n.kind === "rewrite") {
    const miss = rewriteMiss(site, n);
    if (miss) return `never sees ${miss.strip}`;
  }
  if (n.kind === "body_rewrite" && !n.body_rules?.length && !n.location_from) return "add a rule";
  if (n.kind === "splitter") {
    const sum = outs.reduce((a, e) => a + (e.weight ?? 0), 0);
    if (outs.length && sum !== 100) return `weights add up to ${sum}%`;
  }
  return undefined;
}

/* ---------------- body rewrite, on paper ---------------- */

/**
 * Why the edge (Go's RE2) would refuse a pattern the browser accepts: lookaround and
 * backreferences. null when there is nothing to say.
 */
export function re2Problem(pattern: string): string | null {
  if (/\(\?<?[=!]/.test(pattern)) return "lookahead and lookbehind ((?=…), (?<=…)) don't work on the edge (RE2)";
  if (/\(\?<[A-Za-z]/.test(pattern)) return "write named groups as (?P<name>…) for the edge";
  if (/\\[1-9]/.test(pattern)) return "backreferences (\\1) don't work on the edge (RE2)";
  return null;
}

/**
 * Runs body rewrite rules on a sample, in order, the way the edge does: plain text stays plain
 * (a $ in its replacement is just a $), regex replacements may use $1 or ${name}.
 */
export function previewBodyRules(text: string, rules: { find: string; replace: string; regex?: boolean; ignore_case?: boolean }[]): { out: string; count: number; errors: (string | null)[] } {
  let out = text;
  let count = 0;
  const errors = rules.map((r) => {
    if (!r.find) return null;
    let re: RegExp;
    try {
      // RE2 writes named groups (?P<name>…); the browser wants (?<name>…).
      const src = r.regex ? r.find.replace(/\(\?P</g, "(?<") : r.find.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      re = new RegExp(src, r.ignore_case ? "gi" : "g");
    } catch (e) {
      return `doesn't compile: ${(e as Error).message.replace(/^Invalid regular expression: /, "")}`;
    }
    const problem = r.regex ? re2Problem(r.find) : null;
    if (problem) return problem;
    const hits = out.match(re)?.length ?? 0;
    count += hits;
    out = r.regex ? out.replace(re, r.replace.replace(/\$\{([A-Za-z_]\w*)\}/g, "$<$1>").replace(/\$\{(\d+)\}/g, "$$$1")) : out.replace(re, () => r.replace);
    return null;
  });
  return { out, count, errors };
}

/* ---------------- which paths reach a step ---------------- */

/**
 * The path patterns that can reach a step: those of the path matches in front of it. null when
 * any path can (no path match on the way, or a rewrite before it changes the path anyway).
 * Only a match hanging off the router filters: the edge tries matches there, and a match
 * further along passes everything through.
 */
export function pathsReaching(site: ApiDomain, nodeId: string): string[] | null {
  const nodes = new Map(site.routes.nodes.map((n) => [n.id, n]));
  const router = site.routes.nodes.find((n) => n.kind === "router");
  const out = new Set<string>();
  let any = false;
  const seen = new Set<string>();
  const back = (id: string) => {
    if (any || seen.has(id)) return;
    seen.add(id);
    const ins = site.routes.edges.filter((e) => e.to === id);
    if (!ins.length) return; // not connected: nothing reaches it
    for (const e of ins) {
      const from = nodes.get(e.from);
      if (!from || from.kind === "router") {
        any = true; // reached from the router without a path match on the way
        return;
      }
      if (from.kind === "rewrite") {
        any = true; // the path is changed before it gets here: can't tell on paper
        return;
      }
      const filters = from.kind === "match" && from.match_on === "path" && site.routes.edges.some((x) => x.to === from.id && x.from === router?.id);
      if (filters) for (const p of (from.value ?? "").split(",").map((x) => x.trim()).filter(Boolean)) out.add(p);
      else back(from.id);
    }
  };
  back(nodeId);
  return any || !out.size ? null : [...out];
}

/** Whether a path matched by pattern can start with prefix (as a whole segment). */
export function patternReaches(pattern: string, prefix: string): boolean {
  const s = prefix.replace(/\/$/, "");
  if (!s || pattern === "/") return true;
  if (pattern.endsWith("*")) {
    const q = pattern.slice(0, -1);
    return s.startsWith(q) || q === s || q.startsWith(s + "/");
  }
  const p = pattern.replace(/\/$/, "");
  return p === s || p.startsWith(s + "/") || s.startsWith(p + "/");
}

/** What a rewrite step does to one path, the way the edge does it. */
export function rewritePath(path: string, strip?: string, add?: string): string {
  let p = path;
  const s = (strip ?? "").replace(/\/$/, "");
  if (s && (p === s || p.startsWith(s + "/"))) p = p.slice(s.length);
  if (!p.startsWith("/")) p = "/" + p;
  const a = (add ?? "").replace(/\/$/, "");
  if (a) p = p === "/" ? a + "/" : a + p;
  return p;
}

/**
 * A rewrite that removes a prefix none of the requests reaching it can have: say /assets
 * behind a match on /home. Those requests go elsewhere, so the removal never happens.
 */
export function rewriteMiss(site: ApiDomain, n: ApiNode): { strip: string; paths: string[] } | null {
  if (n.kind !== "rewrite" || !n.strip_prefix) return null;
  const paths = pathsReaching(site, n.id);
  if (!paths || paths.some((p) => patternReaches(p, n.strip_prefix!))) return null;
  return { strip: n.strip_prefix.replace(/\/$/, ""), paths };
}

/** The machine or network a destination runs on, for the infrastructure view. */
export function hostGroup(t: Target): string {
  if (t.kind === "tunnel") return "Local tunnels";
  if (t.kind === "mock" || t.kind === "redirect") return "Answered by Ayana";
  const raw = t.kind === "service" ? t.sub : (t.address ?? t.sub);
  const host = raw.replace(/^https?:\/\//i, "").split("/")[0];
  return host.startsWith("[") ? host.slice(0, host.indexOf("]") + 1) : host.split(":")[0] || "unknown";
}

/**
 * Share of the site's traffic arriving at each route node. With destinations pretended down
 * (what-if), a split sends their share to its other branches, as retries and breakers would.
 */
function shareMap(site: ApiDomain, down?: Set<string>): Map<string, number> {
  const m = new Map<string, number>();
  const nodes = new Map(site.routes.nodes.map((n) => [n.id, n]));
  const router = site.routes.nodes.find((n) => n.kind === "router");
  if (!router) return m;
  const isDown = (id: string) => {
    const n = nodes.get(id);
    return !!down?.size && !!n && isEnd(n.kind) && down.has(targetKeyOf(site, n) ?? "");
  };
  const go = (id: string, share: number, depth: number) => {
    if (depth > 32) return;
    m.set(id, Math.min(1, (m.get(id) ?? 0) + share));
    const n = nodes.get(id)!;
    const outs = site.routes.edges.filter((x) => x.from === id);
    const upWeight = n.kind === "splitter" ? outs.filter((e) => !isDown(e.to)).reduce((a, e) => a + (e.weight ?? 0), 0) : 0;
    // Failover: the first cable whose end is up takes it all. Balance: the ones up share it.
    const live = outs.filter((e) => !isDown(e.to));
    const firstUp = live[0]?.id;
    for (const e of outs) {
      // Only requests that carry the header take a match branch: unknown, so drawn idle.
      const into = nodes.get(e.to)?.kind;
      const next =
        into === "match" || n.kind === "match" || n.kind === "maintenance"
          ? 0
          : n.kind === "splitter"
            ? isDown(e.to) || upWeight === 0
              ? 0
              : share * ((e.weight ?? 0) / upWeight)
            : n.kind === "mirror"
              ? share * ((n.sample_rate_pct ?? 0) / 100)
              : n.kind === "failover"
                ? e.id === firstUp
                  ? share
                  : 0
                : n.kind === "balance"
                  ? isDown(e.to) || !live.length
                    ? 0
                    : share / live.length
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

export type StepKind =
  | "splitter"
  | "match"
  | "mirror"
  | "chaos"
  | "mock"
  | "redirect"
  | "tunnel"
  | "rewrite"
  | "headers"
  | "body_rewrite"
  | "failover"
  | "balance"
  | "retry"
  | "limit"
  | "login"
  | "cache"
  | "maintenance"
  | "waitroom";

export const stepDefaults: Record<StepKind, Partial<ApiNode>> = {
  body_rewrite: { body_rules: [] },
  tunnel: { tunnel_id: "tun_dev" },
  splitter: {},
  match: { header: "X-Dev-Route", value: "dev" },
  mirror: { sample_rate_pct: 10 },
  chaos: { latency_ms: 800, error_rate_pct: 5, error_status: 503 },
  mock: { mock_status: 200, mock_body: `{ "ok": true }`, mock_content_type: "application/json" },
  redirect: { redirect_url: "https://", redirect_code: 301, keep_path: true },
  rewrite: { strip_prefix: "/api" },
  headers: { set_response_headers: { "X-Frame-Options": "DENY" }, remove_response_headers: ["Server"] },
  failover: {},
  balance: { balance: "round_robin" },
  retry: { retries: 2, timeout_ms: 5000 },
  limit: { limit_rps: 5, limit_burst: 10 },
  login: { login_user: "admin" },
  cache: { cache_ttl_s: 300 },
  maintenance: { mock_body: "We are doing some maintenance and will be back shortly.", allow_ips: [] },
  waitroom: { max_active: 200 },
};

export const stepWord: Record<StepKind, string> = {
  splitter: "a split",
  match: "a match",
  mirror: "a shadow copy",
  chaos: "a fault",
  mock: "a fixed response",
  redirect: "a redirect",
  tunnel: "a local tunnel",
  rewrite: "a path rewrite",
  headers: "a headers step",
  body_rewrite: "a body rewrite",
  failover: "a failover",
  balance: "a load balancer",
  retry: "a retry",
  limit: "a route rate limit",
  login: "a route login",
  cache: "a route cache",
  maintenance: "a maintenance page",
  waitroom: "a waiting room",
};

/**
 * What the "add a step" menus offer. Most are one kind each; the matches are one kind
 * ("match") that compares different things.
 */
export type StepChoice =
  | "splitter"
  | "match"
  | "match_path"
  | "match_method"
  | "match_query"
  | "match_ip"
  | "match_country"
  | "match_schedule"
  | "mirror"
  | "chaos"
  | "mock"
  | "redirect"
  | "rewrite"
  | "headers"
  | "body_rewrite"
  | "failover"
  | "balance"
  | "retry"
  | "limit"
  | "login"
  | "cache"
  | "maintenance"
  | "waitroom";

export const stepChoices: Record<StepChoice, { kind: StepKind; props: Partial<ApiNode> }> = {
  splitter: { kind: "splitter", props: {} },
  match: { kind: "match", props: { match_on: "header", header: "X-Dev-Route", value: "dev" } },
  match_path: { kind: "match", props: { match_on: "path", header: undefined, value: "/api" } },
  match_method: { kind: "match", props: { match_on: "method", header: undefined, value: "POST,PUT,PATCH,DELETE" } },
  match_query: { kind: "match", props: { match_on: "query", header: "preview", value: "" } },
  match_ip: { kind: "match", props: { match_on: "ip", header: undefined, value: "10.0.0.0/8" } },
  match_country: { kind: "match", props: { match_on: "country", header: undefined, value: "ID" } },
  match_schedule: { kind: "match", props: { match_on: "schedule", header: undefined, value: undefined, days: [1, 2, 3, 4, 5], time_from: "09:00", time_to: "17:00", tz: "Asia/Jakarta" } },
  mirror: { kind: "mirror", props: {} },
  chaos: { kind: "chaos", props: {} },
  mock: { kind: "mock", props: {} },
  redirect: { kind: "redirect", props: {} },
  rewrite: { kind: "rewrite", props: {} },
  headers: { kind: "headers", props: {} },
  body_rewrite: { kind: "body_rewrite", props: {} },
  failover: { kind: "failover", props: {} },
  balance: { kind: "balance", props: {} },
  retry: { kind: "retry", props: {} },
  limit: { kind: "limit", props: {} },
  login: { kind: "login", props: {} },
  cache: { kind: "cache", props: {} },
  maintenance: { kind: "maintenance", props: {} },
  waitroom: { kind: "waitroom", props: {} },
};

const dayWord = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** "Mon–Fri", "Sat, Sun", or "" for every day. */
export function daysText(days?: number[]): string {
  const ds = [...new Set(days ?? [])].filter((d) => d >= 0 && d <= 6).sort((a, b) => a - b);
  if (!ds.length || ds.length === 7) return "";
  const run = ds.every((d, i) => i === 0 || d === ds[i - 1] + 1);
  return run && ds.length > 2 ? `${dayWord[ds[0]]}–${dayWord[ds[ds.length - 1]]}` : ds.map((d) => dayWord[d]).join(", ");
}

/** What a match compares, in a few words: "X-Dev-Route: dev", "path /api", "Mon–Fri 09:00–17:00". */
export function matchLabel(n: ApiNode): string {
  switch (n.match_on) {
    case "path":
      return `path ${n.value ?? ""}`;
    case "method":
      return (n.value ?? "").replace(/\s*,\s*/g, ", ");
    case "query":
      return `?${n.header ?? ""}${n.value ? `=${n.value}` : ""}`;
    case "ip":
      return `from ${n.value ?? ""}`;
    case "country":
      return `in ${(n.value ?? "").toUpperCase()}`;
    case "schedule":
      return `${daysText(n.days)} ${n.time_from ?? ""}–${n.time_to ?? ""}`.trim();
    default:
      return `${n.header ?? "header"}: ${n.value ?? ""}`;
  }
}

const ttlText = (s: number) => (s >= 3600 && s % 3600 === 0 ? `${s / 3600} h` : s >= 60 && s % 60 === 0 ? `${s / 60} min` : `${s} s`);

/** A route step's name on the map and in lists. */
export function stepLabel(n: ApiNode): string {
  switch (n.kind) {
    case "splitter":
      return "Split";
    case "match":
      return `If ${matchLabel(n)}`;
    case "mirror":
      return `Copy ${n.sample_rate_pct ?? 0}%`;
    case "chaos":
      return `Fault${n.latency_ms ? ` +${n.latency_ms} ms` : ""}`;
    case "mock":
      return `Fixed ${n.mock_status ?? 200}`;
    case "redirect":
      return `Redirect ${n.redirect_code ?? 301}`;
    case "tunnel":
      return `Local tunnel · ${(n.tunnel_id ?? "").replace(/^tun_/, "")}`;
    case "rewrite":
      return `Rewrite ${n.strip_prefix || "/"} → ${n.add_prefix || "/"}`;
    case "headers": {
      const c =
        Object.keys(n.set_request_headers ?? {}).length +
        (n.remove_request_headers?.length ?? 0) +
        Object.keys(n.set_response_headers ?? {}).length +
        (n.remove_response_headers?.length ?? 0);
      return `Headers · ${c}`;
    }
    case "body_rewrite": {
      const n2 = n.body_rules?.length ?? 0;
      return `Rewrite body · ${n2} ${n2 === 1 ? "rule" : "rules"}`;
    }
    case "failover":
      return "Failover";
    case "balance":
      return `Balance · ${{ round_robin: "in turn", least_conn: "least busy", sticky: "sticky", random: "random" }[n.balance ?? "round_robin"]}`;
    case "retry":
      return `Retry ×${n.retries ?? 0}`;
    case "limit":
      return `Limit ${n.limit_rps ?? 0}/s`;
    case "login":
      return `Login · ${n.login_user ?? ""}`;
    case "cache":
      return `Cache ${ttlText(n.cache_ttl_s ?? 0)}`;
    case "maintenance":
      return "Maintenance";
    case "waitroom":
      return `Waiting room · ${n.max_active ?? 0}`;
    default:
      return n.kind;
  }
}

/** What a step is for, which sets its colour on the map: one colour per family, the same everywhere. */
export type StepFamily = "route" | "share" | "change" | "guard" | "fault" | "answer";
export function stepFamily(kind: ApiNode["kind"]): StepFamily {
  switch (kind) {
    case "match":
      return "route";
    case "splitter":
    case "balance":
    case "failover":
    case "retry":
    case "mirror":
      return "share";
    case "rewrite":
    case "headers":
    case "body_rewrite":
      return "change";
    case "limit":
    case "login":
    case "cache":
    case "waitroom":
    case "maintenance":
      return "guard";
    case "chaos":
      return "fault";
    default:
      return "answer";
  }
}

/** Steps put in front of the everyday route when added (they pass traffic on). */
const inFront: StepKind[] = ["splitter", "chaos", "rewrite", "headers", "body_rewrite", "failover", "balance", "retry", "limit", "login", "cache", "maintenance", "waitroom"];
/** Steps with several cables out, every one a way the request can go. */
export const manyOut = (k: ApiNode["kind"]) => k === "splitter" || k === "failover" || k === "balance";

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

export function newDraft(choice: StepChoice): Draft {
  const { kind, props } = stepChoices[choice];
  return { id: uid("draft"), kind, props: { ...stepDefaults[kind], ...props }, outs: [] };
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
  // A step with one way out keeps the first cable it had while loose.
  const outs = manyOut(draft.kind) ? draft.outs : draft.outs.slice(0, 1);
  outs.forEach((key, i) => {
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
export const forwards = (k: ApiNode["kind"]) => k === "router" || k === "match" || k === "mirror" || inFront.includes(k as StepKind);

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
export function addStep(site: ApiDomain, choice: StepChoice): { site: ApiDomain; nodeId: string } | { error: string } {
  const { kind, props } = stepChoices[choice];
  const d = clone(site);
  const router = routerOf(d);
  const main = mainOf(d, router);
  const x = Math.max(0, ...d.routes.nodes.map((n) => n.x)) + 240;
  const node: ApiNode = { id: uid(kind === "splitter" ? "split" : kind), kind, x, y: router.y, ...stepDefaults[kind], ...props };

  if (inFront.includes(kind)) {
    if (main?.n.kind === kind && manyOut(kind)) return { error: `${site.host} already has ${stepWord[kind]} up front. Drag a cable from it to add a branch.` };
    d.routes.nodes.push(node);
    if (main) {
      main.e.to = node.id;
      d.routes.edges.push({ id: uid("e"), from: node.id, to: main.n.id, weight: kind === "splitter" ? 100 : undefined });
    } else d.routes.edges.push({ id: uid("e"), from: router.id, to: node.id });
    return { site: d, nodeId: node.id };
  }

  switch (kind) {
    case "match": {
      // Matches are tried in order: a new one goes after the ones already there.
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
  return { error: `${stepWord[kind]} can't be added here.` };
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
  if (inFront.includes(n.kind as StepKind) && outs.length === 1 && ins.length === 1) {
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
  } else if (manyOut(from.kind)) {
    // Failover: the new cable is the next backup. Balance: one more to share the load.
    d.routes.edges.push({ id: uid("e"), from: fromId, to: dest.id });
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
  const old = d.routes.nodes.find((n) => n.id === e.to);
  e.to = dest.id;
  // Like removing a cable: steps after the old end stay (not connected); only an unused end goes.
  if (old && isEnd(old.kind) && !d.routes.edges.some((x) => x.to === old.id)) d.routes.nodes = d.routes.nodes.filter((n) => n !== old);
  return { site: d };
}

/** A failover's backup becomes its main cable: the order of its cables is its order of trying. */
export function promoteEdge(site: ApiDomain, edgeId: string): ApiDomain {
  const d = clone(site);
  const e = d.routes.edges.find((x) => x.id === edgeId);
  if (!e) return d;
  const first = d.routes.edges.findIndex((x) => x.from === e.from);
  d.routes.edges = d.routes.edges.filter((x) => x !== e);
  d.routes.edges.splice(first, 0, e);
  return d;
}

/**
 * Remove one cable inside a site, and nothing else: a step it led to stays on the map, not
 * connected, with everything after it, until a cable is drawn to it again or it is removed.
 * Only an end (a service, an address) that nothing reaches any more goes, since the shared
 * destination is still on the map. A split keeps its other branches, their shares scaled to 100%.
 */
export function unwire(site: ApiDomain, edgeId: string): ApiDomain {
  const d = clone(site);
  const e = d.routes.edges.find((x) => x.id === edgeId);
  if (!e) return d;
  d.routes.edges = d.routes.edges.filter((x) => x !== e);
  const to = d.routes.nodes.find((n) => n.id === e.to);
  if (to && isEnd(to.kind) && !d.routes.edges.some((x) => x.to === to.id)) d.routes.nodes = d.routes.nodes.filter((n) => n !== to);
  if (d.routes.nodes.find((n) => n.id === e.from)?.kind === "splitter") {
    const outs = d.routes.edges.filter((x) => x.from === e.from);
    const sum = outs.reduce((a, x) => a + (x.weight ?? 0), 0);
    if (outs.length && sum === 0) evenWeights(outs);
    else if (outs.length) {
      let left = 100;
      outs.forEach((x, i) => {
        const w = i === outs.length - 1 ? left : Math.round(((x.weight ?? 0) / sum) * 100);
        x.weight = w;
        left -= w;
      });
    }
  }
  return d;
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
      // A maintenance page with nothing after it is whole: everyone sees the page.
      if (n.kind === "router" || isEnd(n.kind) || n.kind === "maintenance") continue;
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
