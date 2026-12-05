import type { Edge, Node } from "@xyflow/react";
import type { Domain, Health, PipelineSlotId } from "@/lib/types";
import { containers, services } from "@/lib/mock";
import type { ApiDomain, ApiEdge, ApiNode, ApiService } from "@/lib/api-types";
import { features } from "@/lib/features";

export type NodeKind = "router" | "match" | "splitter" | "upstream" | "mirror" | "tunnel" | "mock" | "chaos" | "redirect" | "station" | "terminal";

export interface FlowNodeData extends Record<string, unknown> {
  kind: NodeKind;
  title: string;
  // upstream: a registered service, a one-off address, or (hidden) a Docker container
  source?: "service" | "address" | "container";
  service_id?: string;
  health_path?: string;
  host_header?: string;
  skip_tls_verify?: boolean;
  // redirect
  redirect_url?: string;
  redirect_code?: 301 | 302 | 307 | 308;
  keep_path?: boolean;
  // station (a fixed pipeline slot on the rail)
  slot?: PipelineSlotId | "tls";
  returning?: boolean;
  // upstream
  target?: string;
  health?: Health;
  image?: string;
  drain_timeout_sec?: number;
  cb_threshold?: number;
  cb_cooldown?: number;
  // match
  header?: string;
  value?: string;
  // mirror
  sample_rate_pct?: number;
  // tunnel
  tunnel_id?: string;
  local_port?: number;
  // mock
  mock_status?: number;
  mock_body?: string;
  // chaos
  latency_ms?: number;
  error_rate_pct?: number;
  error_status?: number;
}

export interface FlowEdgeData extends Record<string, unknown> {
  weight?: number;
  rps: number;
  p95: number;
  err: number;
  shadow?: boolean;
}

export type FlowNode = Node<FlowNodeData>;
export type FlowEdge = Edge<FlowEdgeData>;

const X = { router: 0, mid: 250, target: 490 };

/* The fixed request lane, in protocol order (PROJECT §4). */
const lane: { slot: PipelineSlotId | "tls"; title: string }[] = [
  { slot: "tls", title: "HTTPS" },
  { slot: "rate_limit", title: "Limit" },
  { slot: "geo_ip", title: "Geo" },
  { slot: "waf", title: "Firewall" },
  { slot: "auth", title: "Login" },
];
const STEP = 76;
const STATION_W = 64;

/** Upstreams are services the operator registered; with Docker discovery on, containers too. */
function health(name: string): { health: Health; image?: string; source: "service" | "address" | "container"; service_id?: string; health_path?: string } {
  const s = services.find((x) => x.name === name);
  if (s) return { health: s.health, source: "service", service_id: s.id, health_path: s.health_path };
  const c = features.docker ? containers.find((x) => x.name === name) : undefined;
  if (c) return { health: c.health, image: c.image, source: "container" };
  return { health: "healthy", source: "address" };
}

type Built = { nodes: FlowNode[]; edges: FlowEdge[]; routerY: number; bottom: number };

/** Sample domains (no API): derive the tree from upstreams, overrides and mirrors. */
function fromMock(d: Domain): Built {
  const nodes: FlowNode[] = [];
  const edges: FlowEdge[] = [];
  const total = d.stats.rps;
  let y = 0;

  // Dev overrides come first: they are matched before the weighted route.
  d.dev_overrides.forEach((o, i) => {
    const mid = `match-${i}`;
    const tun = `tunnel-${o.tunnel_id}`;
    nodes.push({
      id: mid,
      type: "flow",
      position: { x: X.mid, y },
      data: { kind: "match", title: "Header match", header: o.header, value: o.value },
    });
    if (!nodes.some((n) => n.id === tun)) {
      nodes.push({
        id: tun,
        type: "flow",
        position: { x: X.target, y },
        data: { kind: "tunnel", title: `Tunnel ${o.tunnel_id || o.value}`, tunnel_id: o.tunnel_id, local_port: o.value === "sari" ? 5173 : 3000 },
      });
    }
    edges.push({ id: `e-router-${mid}`, source: "router", target: mid, type: "telemetry", data: { rps: 3, p95: 180, err: 0 } });
    edges.push({ id: `e-${mid}-${tun}`, source: mid, target: tun, type: "telemetry", data: { rps: 3, p95: 188, err: 0 } });
    y += 100;
  });

  const routeTop = y;

  if (d.strategy === "weighted" && d.upstreams.length > 1) {
    const splitY = routeTop + ((d.upstreams.length - 1) * 110) / 2;
    nodes.push({
      id: "splitter",
      type: "flow",
      position: { x: X.mid, y: splitY },
      data: { kind: "splitter", title: "Traffic split" },
    });
    edges.push({ id: "e-router-splitter", source: "router", target: "splitter", type: "telemetry", data: { rps: total, p95: d.stats.p95_ms, err: d.stats.error_pct } });
    d.upstreams.forEach((u, i) => {
      const id = `up-${u.id}`;
      nodes.push({
        id,
        type: "flow",
        position: { x: X.target, y: routeTop + i * 110 },
        data: {
          kind: "upstream",
          title: u.id,
          target: u.target,
          ...health(u.id),
          drain_timeout_sec: u.drain_timeout_sec ?? 30,
          cb_threshold: u.circuit_breaker?.error_threshold_pct,
          cb_cooldown: u.circuit_breaker?.cooldown_sec,
        },
      });
      const isOld = i === 0;
      edges.push({
        id: `e-splitter-${id}`,
        source: "splitter",
        target: id,
        type: "telemetry",
        data: {
          weight: u.weight,
          rps: Math.round((total * u.weight) / 100),
          p95: isOld ? 164 : d.stats.p95_ms,
          err: isOld ? 5.8 : 0.3,
        },
      });
    });
    y = routeTop + d.upstreams.length * 110;
  } else if (d.upstreams[0]) {
    const u = d.upstreams[0];
    const id = `up-${u.id}`;
    nodes.push({
      id,
      type: "flow",
      position: { x: X.target, y: routeTop },
      data: {
        kind: "upstream",
        title: u.id,
        target: u.target,
        ...health(u.id),
        drain_timeout_sec: u.drain_timeout_sec ?? 30,
        cb_threshold: u.circuit_breaker?.error_threshold_pct,
        cb_cooldown: u.circuit_breaker?.cooldown_sec,
      },
    });
    edges.push({ id: `e-router-${id}`, source: "router", target: id, type: "telemetry", data: { rps: total, p95: d.stats.p95_ms, err: d.stats.error_pct } });
    y = routeTop + 110;
  }

  d.shadow_mirrors.forEach((m, i) => {
    const mid = `mirror-${i}`;
    const tid = `up-abc-shadow`;
    nodes.push({
      id: mid,
      type: "flow",
      position: { x: X.mid, y },
      data: { kind: "mirror", title: "Shadow mirror", sample_rate_pct: m.sample_rate_pct },
    });
    nodes.push({
      id: tid,
      type: "flow",
      position: { x: X.target, y },
      data: { kind: "upstream", title: "abc-shadow", target: m.target, ...health("abc-shadow"), drain_timeout_sec: 0 },
    });
    edges.push({ id: `e-router-${mid}`, source: "router", target: mid, type: "telemetry", data: { rps: total, p95: 0, err: 0, shadow: true } });
    edges.push({ id: `e-${mid}-${tid}`, source: mid, target: tid, type: "telemetry", data: { rps: total, p95: 131, err: 1.2, shadow: true } });
    y += 100;
  });

  const routerY = Math.max(0, (y - 100) / 2);
  nodes.unshift({
    id: "router",
    type: "flow",
    position: { x: X.router, y: routerY },
    deletable: false,
    data: { kind: "router", title: "Router" },
  });
  return { nodes, edges, routerY, bottom: y };
}

/* ---------------- From the edge's stored routes ---------------- */

function fromRoutes(d: ApiDomain, svcs: ApiService[]): Built {
  const svc = new Map(svcs.map((s) => [s.id, s]));
  const nodes: FlowNode[] = d.routes.nodes.map((n): FlowNode => {
    const base = { id: n.id, type: "flow", position: { x: n.x, y: n.y } };
    const s = n.service_id ? svc.get(n.service_id) : undefined;
    const data: FlowNodeData = { kind: n.kind as NodeKind, title: kindTitle[n.kind] ?? n.kind };
    switch (n.kind) {
      case "router":
        return { ...base, deletable: false, data: { kind: "router", title: "Router" } };
      case "upstream":
        Object.assign(data, {
          title: s ? s.name : (n.address ?? "").replace(/^https?:\/\//, "").split("/")[0],
          source: s ? "service" : "address",
          service_id: n.service_id,
          target: s ? s.url : n.address,
          health: s ? (s.breaker_open ? "degraded" : s.health === "down" ? "down" : s.health === "healthy" ? "healthy" : "unknown") : "unknown",
          health_path: s?.health_path ?? "/",
          drain_timeout_sec: n.drain_timeout_sec ?? 30,
          cb_threshold: n.circuit_breaker?.error_threshold_pct,
          cb_cooldown: n.circuit_breaker?.cooldown_sec,
        });
        break;
      case "match":
        Object.assign(data, { header: n.header, value: n.value });
        break;
      case "mirror":
        Object.assign(data, { sample_rate_pct: n.sample_rate_pct ?? 0 });
        break;
      case "mock":
        Object.assign(data, { mock_status: n.mock_status ?? 200, mock_body: n.mock_body ?? "" });
        break;
      case "chaos":
        Object.assign(data, { latency_ms: n.latency_ms ?? 0, error_rate_pct: n.error_rate_pct ?? 0, error_status: n.error_status ?? 503 });
        break;
      case "redirect":
        Object.assign(data, { redirect_url: n.redirect_url, redirect_code: n.redirect_code, keep_path: n.keep_path });
        break;
      case "tunnel":
        Object.assign(data, { tunnel_id: n.tunnel_id, local_port: 3000 });
        break;
    }
    return { ...base, data };
  });
  const kinds = new Map(d.routes.nodes.map((n) => [n.id, n.kind]));
  const edges: FlowEdge[] = d.routes.edges.map((e) => ({
    id: e.id,
    source: e.from,
    target: e.to,
    type: "telemetry",
    data: { weight: kinds.get(e.from) === "splitter" ? (e.weight ?? 0) : undefined, rps: 0, p95: 0, err: 0, shadow: kinds.get(e.from) === "mirror" || kinds.get(e.to) === "mirror" },
  }));
  const router = nodes.find((n) => n.data.kind === "router");
  const ys = nodes.map((n) => n.position.y);
  return { nodes, edges, routerY: router?.position.y ?? 0, bottom: Math.max(100, ...ys) + 100 };
}

const kindTitle: Record<string, string> = {
  splitter: "Traffic split",
  match: "Header match",
  mirror: "Shadow mirror",
  mock: "Mock response",
  chaos: "Fault injection",
  redirect: "Redirect",
  tunnel: "Local tunnel",
};

/** The canvas for a domain: its routing tree plus the fixed request and response lanes. */
export function buildGraph(d: Domain, svcs: ApiService[] = []): { nodes: FlowNode[]; edges: FlowEdge[] } {
  const { nodes, edges, routerY, bottom: y } = d.raw ? fromRoutes(d.raw, svcs) : fromMock(d);
  const routerX = nodes.find((n) => n.id === "router")?.position.x ?? X.router;

  // Request lane: visitors → checks → router. Fixed: not draggable, not deletable.
  const fixed = { type: "flow", draggable: false, deletable: false, connectable: false } as const;
  const laneY = routerY + 4;
  const firstX = routerX - 40 - lane.length * STEP;
  nodes.push({ id: "in", ...fixed, position: { x: firstX - 90, y: laneY }, data: { kind: "terminal", title: "Visitors" } });
  lane.forEach((s, i) => {
    nodes.push({ id: `st-${s.slot}`, ...fixed, position: { x: firstX + i * STEP, y: laneY }, data: { kind: "station", title: s.title, slot: s.slot } });
  });
  const rail = (source: string, target: string, sourceHandle = "out", targetHandle = "in"): FlowEdge => ({
    id: `rail-${source}-${target}`,
    source,
    target,
    sourceHandle,
    targetHandle,
    type: "rail",
    deletable: false,
    selectable: false,
  });
  const chain = ["in", ...lane.map((s) => `st-${s.slot}`)];
  chain.forEach((id, i) => i > 0 && edges.push(rail(chain[i - 1], id)));
  edges.push(rail(chain.at(-1)!, "router", "out", "lane"));

  // Response lane: back from the router, through the error cleaner, to the visitor.
  const backY = Math.max(y, routerY + 140) + 40;
  const cleanerX = firstX + (lane.length - 1) * STEP;
  nodes.push({ id: "st-sanitizer", ...fixed, position: { x: cleanerX, y: backY }, data: { kind: "station", title: "Clean errors", slot: "sanitizer", returning: true } });
  nodes.push({ id: "out", ...fixed, position: { x: firstX - 90, y: backY }, data: { kind: "terminal", title: "Visitors", returning: true } });
  edges.push(rail("router", "st-sanitizer", "back", "in"));
  edges.push(rail("st-sanitizer", "out"));

  return { nodes, edges };
}

export { STATION_W };

/** The canvas back to the edge's route graph: the fixed lanes stay out, positions are kept. */
export function toRoutes(nodes: FlowNode[], edges: FlowEdge[]): { nodes: ApiNode[]; edges: ApiEdge[] } {
  const tree = nodes.filter((n) => n.data.kind !== "station" && n.data.kind !== "terminal");
  const kinds = new Map(tree.map((n) => [n.id, n.data.kind]));
  return {
    nodes: tree.map((n) => {
      const d = n.data;
      const out: ApiNode = { id: n.id, kind: d.kind as ApiNode["kind"], x: Math.round(n.position.x), y: Math.round(n.position.y) };
      switch (d.kind) {
        case "upstream":
          if (d.source === "service" && d.service_id) out.service_id = d.service_id;
          else out.address = d.target;
          out.drain_timeout_sec = d.drain_timeout_sec;
          if (d.cb_threshold !== undefined) out.circuit_breaker = { error_threshold_pct: d.cb_threshold, cooldown_sec: d.cb_cooldown ?? 15 };
          break;
        case "match":
          Object.assign(out, { header: d.header, value: d.value });
          break;
        case "mirror":
          out.sample_rate_pct = d.sample_rate_pct;
          break;
        case "mock":
          Object.assign(out, { mock_status: d.mock_status, mock_body: d.mock_body });
          break;
        case "chaos":
          Object.assign(out, { latency_ms: d.latency_ms, error_rate_pct: d.error_rate_pct, error_status: d.error_status });
          break;
        case "redirect":
          Object.assign(out, { redirect_url: d.redirect_url, redirect_code: d.redirect_code, keep_path: d.keep_path });
          break;
        case "tunnel":
          out.tunnel_id = d.tunnel_id;
          break;
      }
      return out;
    }),
    edges: edges
      .filter((e) => e.type !== "rail" && kinds.has(e.source) && kinds.has(e.target))
      .map((e) => ({ id: e.id, from: e.source, to: e.target, weight: kinds.get(e.source) === "splitter" ? (e.data?.weight ?? 0) : undefined })),
  };
}

export const nodeDefaults: Record<Exclude<NodeKind, "router" | "upstream" | "station" | "terminal">, Omit<FlowNodeData, "kind">> = {
  match: { title: "Header match", header: "X-Dev-Route", value: "dev" },
  splitter: { title: "Traffic split" },
  mirror: { title: "Shadow mirror", sample_rate_pct: 10 },
  tunnel: { title: "Local tunnel", tunnel_id: "tun_new", local_port: 3000 },
  mock: { title: "Mock response", mock_status: 200, mock_body: `{ "ok": true }` },
  chaos: { title: "Fault injection", latency_ms: 1500, error_rate_pct: 10, error_status: 503 },
  redirect: { title: "Redirect", redirect_url: "https://", redirect_code: 301, keep_path: true },
};

/** Kinds that can send traffic onward (have a source handle). */
export const hasSource: Record<NodeKind, boolean> = {
  router: true,
  match: true,
  splitter: true,
  mirror: true,
  chaos: true,
  upstream: false,
  tunnel: false,
  mock: false,
  redirect: false,
  station: false,
  terminal: false,
};
