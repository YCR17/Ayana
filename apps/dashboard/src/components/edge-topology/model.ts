import type { ReactNode } from "react";
import type { Edge, Node } from "@xyflow/react";
import type { ApiAuth, ApiDomain, ApiEdge, ApiEdgeState, ApiNode, ApiRule, ApiService, ApiStepState } from "@/lib/api-types";
// By path, with its extension: the tests load this file with node alone, which knows no "@/".
import { ANY_HOST, siteName } from "../../lib/site-address.ts";

/*
  The edge-wide topology: every site on the left, every place traffic ends on the right
  (shared services, one-off addresses, local tunnels, fixed answers), and the cables between them.
  A service used by many sites is drawn once, with one cable per site: the many-to-many view.
  An expanded site also shows its route steps (splits, matches, copies) between the two.
*/

export type TargetKind = "service" | "address" | "tunnel" | "mock" | "redirect" | "static";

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
  /** only reached through a step that is switched off: connected, but nothing goes there */
  off?: boolean;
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
    case "static":
      return `local:${site.id}:${n.id}`;
    default:
      return null;
  }
}

const isEnd = (k: ApiNode["kind"]) => k === "upstream" || k === "tunnel" || k === "mock" || k === "redirect" || k === "static";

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
    /** The destination an end step stands for, put on the list once. */
    const targetOf = (n: ApiNode): string => {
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
                : n.kind === "static"
                  ? `Files · ${n.folder || "?"}`
                  : n.kind === "mock"
                  ? `Fixed ${n.mock_status ?? 200}`
                  : `Redirect ${n.redirect_code ?? 301}`,
          sub: n.kind === "upstream" ? (n.address ?? "") : n.kind === "redirect" ? strip(n.redirect_url ?? "") : `on ${siteName(site.host)}`,
          health: n.kind === "upstream" ? "unknown" : "healthy",
          address: n.address,
          tags: [],
        });
      }
      return key;
    };
    // off: reached only through a step that is switched off. The cable is still there and still
    // leads somewhere; nothing goes down it.
    const walk = (id: string, share: number, shadow: boolean, match: string | undefined, weight: number | undefined, off = false) => {
      const n = nodes.get(id);
      const at = id + share + shadow + match + off;
      if (!n || seen.has(at)) return;
      seen.add(at);
      if (isEnd(n.kind)) {
        const key = targetOf(n);
        if (n.state) {
          share = 0; // switched off: it gets nothing
          off = true;
        }
        const prev = found.get(key);
        if (prev) {
          prev.share = Math.min(1, prev.share + share);
          prev.weight = undefined;
          prev.off = prev.off && off;
        } else found.set(key, { id: `${site.id}→${key}`, site: site.id, target: key, share, shadow, match, weight, off: off || undefined });
        return;
      }
      const kids = out(id);
      // Switched off: nothing goes on (block), or everything takes one cable (pass). The cables
      // that nothing takes are walked too, with no share, so what they lead to stays connected.
      if (n.state === "block") {
        for (const e of kids) walk(e.to, 0, shadow, match, undefined, true);
        return;
      }
      if (n.state === "pass") {
        const way = passWay(site, n);
        for (const e of kids) {
          if (e === way) walk(e.to, share, shadow, match, undefined, off);
          else walk(e.to, 0, shadow, match, undefined, true);
        }
        return;
      }
      const go = (to: string, s: number, sh: boolean, m: string | undefined, w: number | undefined) => walk(to, s, sh, m, w, off);
      if (n.kind === "condition") {
        for (const e of kids) go(e.to, e.branch === "else" ? share : 0, shadow, e.branch === "else" ? match : `rule ${ruleName(n, n.rules?.find((r) => r.id === e.branch) ?? { id: "", match: [], steps: [] })}`, undefined);
        return;
      }
      const mid = twoWay(site, n); // a copy or a match further along: two cables
      kids.forEach((e, i) => {
        // A ban: the way on carries what came in; the caught cable is for the few it catches.
        if (n.kind === "ban") go(e.to, e.branch === "caught" ? 0 : share, shadow, e.branch === "caught" ? "caught by the ban" : match, undefined);
        else if (n.kind === "splitter") go(e.to, share * ((e.weight ?? 0) / 100), shadow, match, e.weight);
        else if (n.kind === "switch") go(e.to, e.id === n.active ? share : 0, shadow, match, undefined);
        else if (n.kind === "mirror" && (!mid || e.branch === "copy")) go(e.to, share * ((n.sample_rate_pct ?? 0) / 100), true, match, undefined);
        else if (n.kind === "mirror") go(e.to, share, shadow, match, undefined);
        else if (n.kind === "match" && mid && (e.branch === "else" || kids.length === 1)) go(e.to, share, shadow, match, undefined);
        else if (n.kind === "match") go(e.to, 0, shadow, matchLabel(n), undefined);
        // Backups wait; a balancer shares evenly; past a maintenance page only listed addresses go.
        else if (n.kind === "failover") go(e.to, i === 0 ? share : 0, shadow, match, undefined);
        else if (n.kind === "balance") go(e.to, share / kids.length, shadow, match, undefined);
        else if (n.kind === "maintenance") go(e.to, 0, shadow, match, undefined);
        else go(e.to, share, shadow, match, undefined);
      });
    };
    const router = site.routes.nodes.find((n) => n.kind === "router");
    // Where requests start: the router's routes, or, when the site's cable was moved to another
    // step or straight to an end (routes.entry), there. A site with its cable removed
    // (unplugged) still has its routes, with nothing going down them.
    const entry = site.routes.entry && !site.routes.unplugged ? nodes.get(site.routes.entry) : undefined;
    const unplugged = !!site.routes.unplugged && (frontOf(site).length > 0 || !!site.routes.entry);
    if (entry) walk(entry.id, 1, false, undefined, undefined);
    else if (router) for (const e of out(router.id)) walk(e.to, unplugged ? 0 : 1, false, undefined, undefined, unplugged);
    // An end nothing reaches any more stays on the map, not connected, until it is removed.
    for (const n of site.routes.nodes) if (isEnd(n.kind)) targetOf(n);
    links.push(...found.values());
  }
  return { targets, links };
}

/**
 * What the search box and the tag buttons leave on the map. A matching service brings the sites
 * whose routes name it, with all their steps and cables; a matching site brings the destinations
 * it names. By the route, not by the traffic that gets through: a switched-off step, or a cable
 * not drawn yet, must not hide a site that plainly uses the service.
 */
export function filterMap(
  state: ApiEdgeState,
  targets: Map<string, Target>,
  links: Link[],
  onMap: { sites: Set<string>; targets: Set<string> },
  q: string,
  tag: string | null,
): { visibleSites: Set<string>; visibleTargets: Set<string> } {
  const term = q.trim().toLowerCase();
  if (!term && !tag) return { visibleSites: onMap.sites, visibleTargets: onMap.targets };
  const tHit = (t: Target) => (!tag || t.tags.includes(tag)) && (!term || t.label.toLowerCase().includes(term) || t.sub.toLowerCase().includes(term));
  const sHit = new Set(!tag && term ? state.sites.filter((s) => onMap.sites.has(s.id) && siteName(s.host).toLowerCase().includes(term)).map((s) => s.id) : []);
  const vt = new Set([...targets.values()].filter((t) => onMap.targets.has(t.key) && tHit(t)).map((t) => t.key));
  const vs = new Set(sHit);
  // Which sites name which destination in their routes, reached or not.
  const naming = new Map<string, Set<string>>();
  for (const s of state.sites) {
    for (const n of s.routes.nodes) {
      const key = isEnd(n.kind) ? targetKeyOf(s, n) : null;
      if (key) naming.set(key, (naming.get(key) ?? new Set()).add(s.id));
    }
  }
  for (const l of links) {
    if (vt.has(l.target) && onMap.sites.has(l.site)) vs.add(l.site);
    if (sHit.has(l.site)) vt.add(l.target);
  }
  for (const [key, ids] of naming) {
    if (vt.has(key)) for (const id of ids) if (onMap.sites.has(id)) vs.add(id);
    if ([...ids].some((id) => sHit.has(id)) && targets.has(key)) vt.add(key);
  }
  return { visibleSites: vs, visibleTargets: vt };
}

/**
 * The steps in front of the router, from where requests come in to the one that hands them to
 * the router: every request passes them, whatever route it takes after (pkg/config Front).
 */
export function frontOf(site: ApiDomain): string[] {
  const router = site.routes.nodes.find((n) => n.kind === "router");
  const chain: string[] = [];
  if (!router) return chain;
  const seen = new Set([router.id]);
  for (let at = router.id; ; ) {
    const ins = site.routes.edges.filter((e) => e.to === at);
    if (ins.length !== 1 || seen.has(ins[0].from)) break;
    at = ins[0].from;
    seen.add(at);
    chain.unshift(at);
  }
  return chain;
}

/**
 * What a site used to keep on itself (its HTTPS and its checks), as steps in front of its router.
 * The same as the engine does (pkg/config AsSteps), so a site saved before they were steps, or an
 * edge that has not moved them yet, shows them where they are. Ids are fixed, so doing it twice
 * gives the same steps.
 */
export const guardsAsSteps = (site: ApiDomain): ApiDomain => httpsAsStep(checksAsSteps(site));

/** Everything the site's cable leads to: nothing once it is cut; from the router when no step is in front. */
export function fedBySite(site: ApiDomain): Set<string> {
  const fed = new Set<string>();
  const front = frontOf(site);
  if (site.routes.unplugged && (front.length || site.routes.entry)) return fed;
  const walk = (id: string) => {
    if (fed.has(id)) return;
    fed.add(id);
    for (const e of site.routes.edges) if (e.from === id) walk(e.to);
  };
  const head = site.routes.entry ?? front[0] ?? site.routes.nodes.find((n) => n.kind === "router")?.id;
  if (head) walk(head);
  return fed;
}

/** Whether the site has HTTPS: an HTTPS step, switched on, that the site's cable leads to (pkg/config HTTPS). */
export function httpsOn(site: ApiDomain): boolean {
  if (!site.pipeline?.tls?.as_step) return !!site.cert?.mode && site.cert.mode !== "none";
  const fed = fedBySite(site);
  return site.routes.nodes.some((n) => n.kind === "https" && !n.state && fed.has(n.id));
}

/** Cables a step in first on the site's cable, wherever that cable goes. */
function putFirst(d: ApiDomain, node: ApiNode) {
  const router = routerOf(d);
  const front = frontOf(d);
  const at = d.routes.entry;
  // "Unplugged" means nothing without steps in front: don't let the new one bring it to life.
  if (!front.length && !at) delete d.routes.unplugged;
  if (at && front.includes(at)) for (const e of d.routes.edges) if (e.to === at) e.to = node.id;
  d.routes.nodes.push(node);
  let id = `https-e-${node.id}`;
  for (let i = 2; d.routes.edges.some((e) => e.id === id); i++) id = `https-e-${node.id}-${i}`;
  d.routes.edges.push({ id, from: node.id, to: at ?? front[0] ?? router.id });
  if (at) d.routes.entry = node.id;
  if (d.routes.entry === frontOf(d)[0]) delete d.routes.entry;
}

/** A site with a certificate from before HTTPS was a step gets the step (pkg/config HTTPSAsStep). */
function httpsAsStep(site: ApiDomain): ApiDomain {
  const t = site.pipeline?.tls;
  if (!t || t.as_step) return site;
  const d = clone(site);
  d.pipeline.tls.as_step = true;
  const cert = !!site.cert?.mode && site.cert.mode !== "none";
  if (cert && !d.routes.nodes.some((n) => n.kind === "https")) {
    let id = "https";
    for (let i = 2; d.routes.nodes.some((n) => n.id === id); i++) id = `https-${i}`;
    putFirst(d, { id, kind: "https", x: 0, y: 0 });
  }
  return d;
}

/**
 * The checks a site used to run in front of every route (clean errors, rate limit, countries,
 * firewall, login, cache), as steps, in the order a request met them (pkg/config GuardsAsSteps).
 */
function checksAsSteps(site: ApiDomain): ApiDomain {
  const p = site.pipeline;
  if (!p) return site;
  const on = (k: keyof typeof p) => !!(p[k] as { enabled?: boolean } | undefined)?.enabled;
  if (!(["sanitizer", "rate_limit", "geo_ip", "waf", "auth", "cache"] as const).some(on)) return site;
  const d = clone(site);
  const q = d.pipeline;
  const allow = [...(q.geo_ip?.allow_ips ?? [])];
  const chain: ApiNode[] = [];
  const at = (id: string, kind: ApiNode["kind"], props: Partial<ApiNode>) => chain.push({ id, kind, x: 0, y: 0, ...props });
  if (q.sanitizer?.enabled) at("guard-clean", "clean", { masking: { mask_pii: q.sanitizer.mask_pii, mask_cards: q.sanitizer.mask_cards, mask_tokens: q.sanitizer.mask_tokens } });
  if (q.rate_limit?.enabled) {
    const rl = q.rate_limit;
    at("guard-limit", "limit", {
      limit_rps: rl.rps,
      limit_burst: rl.burst,
      limit_status: rl.status,
      allow_ips: allow,
      ...(rl.key === "api_key" ? { limit_key: "api_key" as const, limit_header: q.auth?.api_header } : rl.key === "header" ? { limit_key: "header" as const, limit_header: rl.key_header } : {}),
    });
  }
  if (q.geo_ip?.enabled) at("guard-geo", "geo", { geo: { mode: q.geo_ip.mode === "allow" ? "allow" : "block", block_countries: q.geo_ip.block_countries ?? [], block_asn: q.geo_ip.block_asn ?? [], allow_ips: q.geo_ip.allow_ips ?? [] } });
  if (q.waf?.enabled) {
    const w = q.waf;
    at("guard-firewall", "firewall", { waf: { mode: w.mode === "prevention" ? "prevention" : "detection", ruleset: w.ruleset, paranoia: w.paranoia, anomaly_threshold: w.anomaly_threshold, exclusions: w.exclusions ?? [] }, allow_ips: allow });
  }
  if (q.auth?.enabled) {
    const a = q.auth;
    at("guard-login", "login", {
      auth: {
        kind: (a.kind as ApiAuth["kind"]) || "basic",
        realm: a.realm,
        users: (a.users ?? []).map((u) => ({ name: u.name })),
        api_header: a.api_header,
        api_keys: (a.api_keys ?? []).map((k) => ({ ...k })),
        jwt: a.jwt,
        skip_paths: a.skip_paths ?? [],
      },
      has_login: !!a.users?.length,
      allow_ips: allow,
    });
  }
  if (q.cache?.enabled) {
    const c = q.cache;
    at("guard-cache", "cache", { cache_ttl_s: c.ttl_s, cache_max_kb: c.max_body_kb, cache_paths: c.paths?.length ? c.paths : undefined, cache_coalesce: c.coalesce || undefined, ...(q.auth?.enabled ? { state: "pass" as const } : {}) });
  }
  for (const k of ["sanitizer", "rate_limit", "geo_ip", "waf", "auth", "cache"] as const) if (q[k]) (q[k] as { enabled: boolean }).enabled = false;
  const router = routerOf(d);
  const taken = new Set(d.routes.nodes.map((n) => n.id));
  for (const n of chain) {
    const base = n.id;
    for (let i = 2; taken.has(n.id); i++) n.id = `${base}-${i}`;
    taken.add(n.id);
  }
  const edgeTaken = new Set(d.routes.edges.map((e) => e.id));
  const edge = (from: string, to: string): ApiEdge => {
    let id = `guard-e-${from}`;
    for (let i = 2; edgeTaken.has(id); i++) id = `guard-e-${from}-${i}`;
    edgeTaken.add(id);
    return { id, from, to };
  };
  const head = frontOf(d)[0];
  d.routes.edges.push(edge(chain[chain.length - 1].id, head ?? router.id));
  for (let i = 0; i + 1 < chain.length; i++) d.routes.edges.push(edge(chain[i].id, chain[i + 1].id));
  d.routes.nodes.push(...chain);
  return d;
}

/** The step that hands requests to the router: cables leaving the router are drawn from it. */
export const lastFront = (site: ApiDomain): string | undefined => frontOf(site).at(-1);

/* ---------------- layout ---------------- */

export const SITE_W = 250;
export const SITE_H = 84; // the site card: header and numbers (views.tsx)
const INNER_X = SITE_W + 110; // from the site card to its first step: long enough to read as a cable
const TARGET_GAP = 110; // from the last step to the destination it sends to
const COL = 190; // a column of steps with nothing measured yet, or no steps at all
const CABLE = 120; // clear space between two columns of steps: room for a cable to fan out and carry its number
const ROW = 70;
const GAP = 26;
const TARGET_H = 64;

export type TopoNodeData = {
  role: "site" | "target" | "inner" | "visitors" | "popup" | "frame" | "note" | "block";
  /** block: which group block, how many steps are in it, and whether it is folded */
  blockId?: string;
  count?: number;
  collapsed?: boolean;
  /** block: its ports, in and out (each with a dot outside and one inside), and their names */
  ports?: { ins: { id: string; name?: string }[]; outs: { id: string; name?: string }[] };
  /** block: the names of what is in it, shown on the folded box */
  inside?: string[];
  /** a step that leads nowhere, or another problem worth seeing on the map itself */
  warn?: string;
  /** a step only reached through one that is switched off: still connected, but nothing arrives */
  unreached?: boolean;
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
  /** popup: tallest it may be, in map units, so it fits the visible map (it scrolls inside) */
  maxH?: number;
  /** a loose step, not part of any site yet */
  draft?: boolean;
  /** a step in front of the router: every request of its site passes it */
  front?: boolean;
  /** a copy or a match further along: its two ways out, each with its own handle */
  ways?: "copy" | "match" | "ban";
  /** a switch: one row and one dot per cable, and which of them is picked */
  exits?: { id: string; label: string; active: boolean }[];
  /** how this step can be switched off, and what its being off means (offWays, offWord) */
  off?: { ways: ApiStepState[]; cables?: { id: string; label: string }[]; word?: string };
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
  /** a switched-off step does not send anything down this cable: drawn as disabled, still connected */
  off?: boolean;
  /** a cable inside an unfolded site: which site and which of its route edges */
  siteId?: string;
  edgeId?: string;
  weight?: number;
  fromSplit?: boolean;
  /** a cable out of a loose step, to a shared target */
  draftId?: string;
  draftKey?: string;
  /** a design cable inside a group block that belongs to no site yet */
  blockWire?: { block: string; wire: string };
  /** the cable from a site card to its first step in front (drawn; no cable in the routes) */
  front?: boolean;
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

/** The destinations a site has a cable to, reached by traffic or not: what its routes name and connect. */
export function cabledTargets(site: ApiDomain): string[] {
  const keys = new Set<string>();
  for (const e of site.routes.edges) {
    const end = site.routes.nodes.find((n) => n.id === e.to);
    const key = end && isEnd(end.kind) ? targetKeyOf(site, end) : null;
    if (key) keys.add(key);
  }
  return [...keys];
}

/**
 * The cables nothing goes down because a step is switched off, and the steps only they lead to.
 * They stay on the map, connected, and are drawn as disabled: a step that is off blocks
 * everything (block) or sends everything down one cable (pass), and the cables it leaves unused,
 * and whatever is behind them that no other cable reaches, wait until it is switched on again.
 */
export function deadCables(site: ApiDomain): { edges: Set<string>; nodes: Set<string> } {
  const dead = { edges: new Set<string>(), nodes: new Set<string>() };
  const byId = new Map(site.routes.nodes.map((n) => [n.id, n]));
  const router = site.routes.nodes.find((n) => n.kind === "router");
  if (!router || site.routes.unplugged) return dead;
  const outsOf = (id: string) => site.routes.edges.filter((e) => e.from === id);
  // What a step sends traffic down, switched off or not.
  const carried = (n: ApiNode, es: ApiEdge[]) => (n.kind === "router" || !n.state ? es : n.state === "block" ? [] : es.filter((e) => e === passWay(site, n)));
  const alive = new Set<string>();
  const start = frontOf(site)[0] ?? router.id;
  for (const q = [start]; q.length; ) {
    const id = q.shift()!;
    const n = byId.get(id);
    if (!n || alive.has(id)) continue;
    alive.add(id);
    for (const e of carried(n, outsOf(id))) q.push(e.to);
  }
  const behind: string[] = [];
  for (const n of site.routes.nodes) {
    if (n.kind === "router" || !n.state || !alive.has(n.id)) continue;
    const kept = new Set(carried(n, outsOf(n.id)));
    for (const e of outsOf(n.id)) {
      if (kept.has(e)) continue;
      dead.edges.add(e.id);
      behind.push(e.to);
    }
  }
  // What only those cables lead to goes quiet too.
  for (const seen = new Set<string>(); behind.length; ) {
    const id = behind.shift()!;
    if (seen.has(id)) continue;
    seen.add(id);
    if (alive.has(id)) continue;
    dead.nodes.add(id);
    for (const e of outsOf(id)) {
      dead.edges.add(e.id);
      behind.push(e.to);
    }
  }
  return dead;
}

/** Depth of each route step below the router, for laying an expanded site out in columns. */
function depths(site: ApiDomain): Map<string, number> {
  const out = new Map<string, number>();
  const router = site.routes.nodes.find((n) => n.kind === "router");
  if (!router) return out;
  // Steps in front of the router come first, in their line; the routes after them.
  const front = frontOf(site);
  front.forEach((id, i) => out.set(id, i + 1));
  const q: [string, number][] = [[router.id, front.length]];
  const visit = () => {
    while (q.length) {
      const [id, d] = q.shift()!;
      for (const e of site.routes.edges.filter((x) => x.from === id)) {
        if (out.has(e.to) || e.to === router.id) continue;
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

/**
 * A site's steps in the order a request meets them: the ones in front of the router first, then
 * the routes after it, column by column. The router and the destinations at the end are not
 * steps. For lists (the site's page), not for the map.
 */
export function routeSteps(site: ApiDomain): ApiNode[] {
  const order = depths(site);
  return site.routes.nodes
    .map((n, i) => ({ n, i }))
    .filter(({ n }) => n.kind !== "router" && !isEnd(n.kind) && order.has(n.id))
    .sort((a, b) => order.get(a.n.id)! - order.get(b.n.id)! || a.i - b.i)
    .map(({ n }) => n);
}

/** What a site's firewall step does: blocks, only watches, is switched off, or there is none. */
export function firewallOf(site: ApiDomain): "prevention" | "detection" | "off" | null {
  const steps = routeSteps(guardsAsSteps(site)).filter((n) => n.kind === "firewall");
  if (!steps.length) return null;
  if (steps.every((n) => n.state)) return "off";
  return steps.some((n) => !n.state && n.waf?.mode === "prevention") ? "prevention" : "detection";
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
    /** what is on the map, in the order it was put there ("site:ID", "t:KEY"): sites stack in this order */
    order?: string[];
  },
): { nodes: TopoNode[]; edges: TopoEdge[] } {
  const out = layoutInner(state, opts);
  if (opts.measured) for (const n of out.nodes) if (opts.measured[n.id]) n.measured = opts.measured[n.id];
  return out;
}

const fmtRate = (r: number) => (r >= 100 ? `${Math.round(r)}/s` : r >= 10 ? `${r.toFixed(0)}/s` : `${r.toFixed(1)}/s`);

function layoutInner(state: ApiEdgeState, opts: Parameters<typeof layout>[1]): { nodes: TopoNode[]; edges: TopoEdge[] } {
  const { targets, links } = analyse(state, opts.tunnels);
  // Sites stack top to bottom in the order they were put on the map, a new one last: one that
  // sorts into the middle of the list must not push the others down.
  const rank = (id: string) => {
    const at = opts.order?.indexOf(`site:${id}`) ?? -1;
    return at < 0 ? Number.MAX_SAFE_INTEGER : at;
  };
  const sites = state.sites
    .filter((s) => opts.visibleSites.has(s.id))
    .map((s, i) => ({ s, i }))
    .sort((a, b) => rank(a.s.id) - rank(b.s.id) || a.i - b.i)
    .map(({ s }) => s);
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
  // Columns of steps start where the one before ends (steps differ in width, and a fixed
  // distance either overlaps the wide ones or leaves no room for the cable). Every site's steps
  // of the same depth share a column, so the map reads in straight lines.
  const colX = new Map<number, number>();
  let colEnd = INNER_X;
  for (let d = 1; d <= maxDepth; d++) {
    colX.set(d, colEnd);
    let widest = 0;
    for (const s of sites) {
      const ds = siteDepths.get(s.id);
      if (!ds) continue;
      for (const [nid, dd] of ds) {
        const n = s.routes.nodes.find((x) => x.id === nid);
        if (dd === d && n && !isEnd(n.kind)) widest = Math.max(widest, opts.measured?.[`in:${s.id}:${nid}`]?.width ?? 180);
      }
    }
    colEnd += widest + CABLE;
  }
  const targetX = maxDepth ? colEnd + 50 : INNER_X + COL + 90;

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
      // Side by side is fine however narrow the gap (steps of one route sit a few pixels apart on
      // purpose); the margin only counts above and below, or every step would be pushed down.
      const hit = taken.find((r) => q.x < r.x + r.w && q.x + w > r.x && q.y < r.y + r.h + PAD && q.y + h + PAD > r.y);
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
      const deadOf = deadCables(s);
      const frontIds = new Set(frontOf(s));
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
            position: placeAt(iid, { x: colX.get(d) ?? INNER_X + (d - 1) * COL, y: top }),
            data: {
              role: "inner",
              inner: n,
              siteId: s.id,
              dim: fp ? dimmed(iid) : dimmed(id),
              hot: opts.selected === iid || opts.focus === iid,
              readOnly: opts.readOnly,
              warn: stepWarning(s, n),
              unreached: deadOf.nodes.has(nid),
              front: frontIds.has(nid),
              ways: twoWay(s, n) ? (n.kind === "mirror" ? "copy" : n.kind === "ban" ? "ban" : "match") : undefined,
              exits:
                n.kind === "switch"
                  ? s.routes.edges
                      .filter((e) => e.from === n.id)
                      .map((e) => {
                        const t = s.routes.nodes.find((x) => x.id === e.to);
                        // a destination goes by its own name, as on its card
                        const dest = t && isEnd(t.kind) ? targets.get(targetKeyOf(s, t) ?? "")?.label : undefined;
                        return { id: e.id, label: e.name || dest || (t ? stepLabelShort(s, t) : e.to), active: e.id === n.active };
                      })
                  : undefined,
              off: {
                ways: offWays(s, n),
                // a split or a balancer off: which cable everything takes
                cables:
                  n.kind === "splitter" || n.kind === "balance"
                    ? s.routes.edges
                        .filter((e) => e.from === n.id)
                        .map((e) => {
                          const t = s.routes.nodes.find((x) => x.id === e.to);
                          return { id: e.id, label: `${t ? stepLabelShort(s, t) : e.to}${n.kind === "splitter" ? ` (${e.weight ?? 0}%)` : ""}` };
                        })
                    : undefined,
                word: offWord(s, n) || undefined,
              },
            },
          });
        });
      }
    }
    y += h + GAP;
  }

  // Targets, ordered by the sites that use them so cables cross as little as possible.
  const visibleLinks = links.filter((l) => opts.visibleSites.has(l.site) && opts.visibleTargets.has(l.target));
  // Where each destination's cables come from: the step (or the site's card, when it shows no
  // steps) each one leaves. A destination goes just past the last of them, at their height.
  const placed = new Map(nodes.map((n) => [n.id, n]));
  const spot = (id: string) => {
    const n = placed.get(id);
    if (!n) return undefined;
    const size = opts.measured?.[id] ?? (id.startsWith("site:") ? { width: SITE_W, height: SITE_H } : { width: 180, height: 48 });
    return { y: n.position.y + size.height / 2, right: n.position.x + size.width };
  };
  const sources = new Map<string, { y: number; right: number }[]>();
  const addSource = (key: string, from: string) => {
    const at = spot(from);
    if (at) sources.set(key, [...(sources.get(key) ?? []), at]);
  };
  for (const s of sites) {
    if (!opts.expanded.has(s.id)) continue;
    const router = s.routes.nodes.find((n) => n.kind === "router");
    const front = frontOf(s);
    const fanOut = front.length ? `in:${s.id}:${front[front.length - 1]}` : `site:${s.id}`;
    for (const e of s.routes.edges) {
      const dest = s.routes.nodes.find((x) => x.id === e.to);
      if (!dest || !isEnd(dest.kind)) continue;
      const key = targetKeyOf(s, dest);
      if (key && opts.visibleTargets.has(key)) addSource(key, e.from === router?.id ? fanOut : `in:${s.id}:${e.from}`);
    }
  }
  for (const l of visibleLinks) if (!sources.has(l.target) || !opts.expanded.has(l.site)) addSource(l.target, `site:${l.site}`);
  const shown = [...targets.values()].filter((t) => opts.visibleTargets.has(t.key));
  const bary = (t: Target) => {
    const at = sources.get(t.key);
    return at?.length ? at.reduce((a, b) => a + b.y, 0) / at.length : Number.POSITIVE_INFINITY;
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
        zIndex: -2, // under group blocks, as group frames are
        style: { width: 236 + 36, height: ty - top + 4 },
        data: { role: "frame", label: host },
      });
      ty += 30;
    }
  } else {
    // Each destination sits right of the last step that sends to it, at that step's height, so a
    // short route is not stretched to the end of the longest one. In order of height, each one
    // moves down past what it would overlap. Destinations nothing sends to wait below it all.
    let idleY: number | null = null;
    for (const t of shown) {
      const id = `t:${t.key}`;
      const from = sources.get(t.key);
      let want: { x: number; y: number };
      if (from?.length) {
        want = { x: Math.max(...from.map((f) => f.right)) + TARGET_GAP, y: bary(t) - TARGET_H / 2 };
      } else {
        idleY ??= Math.max(0, ...nodes.map((n) => n.position.y + (opts.measured?.[n.id]?.height ?? 60))) + 40;
        want = { x: targetX, y: idleY };
      }
      const pos = placeAt(id, want);
      if (!from?.length) idleY = pos.y + TARGET_H + 14;
      ty = Math.max(ty, pos.y + TARGET_H + 14); // where steps with no site yet are put, below all of it
      nodes.push({ id, type: "target", position: pos, data: targetData(t, id) });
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
      // With steps in front of the router, the routes fan out from the last of them.
      const front = frontOf(s);
      const fanOut = front.length ? `in:${s.id}:${front[front.length - 1]}` : `site:${s.id}`;
      const nodeId = (nid: string) => {
        const n = kinds.get(nid);
        if (!n) return null;
        if (n.id === router?.id) return fanOut;
        if (isEnd(n.kind)) {
          const k = targetKeyOf(s, n)!;
          return opts.visibleTargets.has(k) ? `t:${k}` : null;
        }
        return `in:${s.id}:${n.id}`;
      };
      const share = shareMap(s, opts.whatIf);
      const deadSite = deadCables(s);
      // A what-if touches this site: show where its traffic would go, not where it goes now.
      const guess = !!opts.whatIf?.size && s.routes.nodes.some((n) => isEnd(n.kind) && opts.whatIf!.has(targetKeyOf(s, n) ?? ""));
      const live = guess ? undefined : opts.edgeStats?.[s.id];
      const onTrail = opts.trail?.site === s.id ? new Set(opts.trail.edges.slice(0, opts.trail.upto ?? opts.trail.edges.length)) : null;
      // Into the first step in front: from the site card, carrying all of the site's traffic.
      // Or wherever that cable was moved to (routes.entry), like any cable.
      const entry = s.routes.entry ? nodeId(s.routes.entry) : front.length ? `in:${s.id}:${front[0]}` : null;
      if (entry && !s.routes.unplugged) {
        const head = entry;
        const on = !!onTrail || (fp ? fp.canvas.has(head) : opts.focus === `site:${s.id}`);
        edges.push({
          id: `front:${s.id}`,
          source: `site:${s.id}`,
          target: head,
          type: "topo",
          reconnectable: opts.readOnly ? false : "target",
          data: { rps: siteRps, err, idle: siteRps === 0, siteId: s.id, edgeId: FRONT_CABLE, front: true, dim: opts.trail ? !onTrail : fp ? !on : dimmed(`site:${s.id}`), hot: on, trail: !!onTrail },
        });
      }
      for (const e of s.routes.edges) {
        if (e.to === router?.id) continue; // the last step in front hands over to the router: drawn as the fan-out
        const from = nodeId(e.from);
        const to = nodeId(e.to);
        if (!from || !to) continue;
        const src = kinds.get(e.from);
        const dest = kinds.get(e.to);
        const shadow = isCopyCable(s, e); // dashed: a copy; a copy's way on is a plain cable
        // Real numbers when the edge reports this cable; otherwise the site's traffic times its share.
        // Once the edge reports on this site, a cable it does not list carried nothing: it must not
        // be drawn busy from a guess (a ban's way on, when only decoys were asked for).
        const st = live?.[e.id];
        const off = deadSite.edges.has(e.id);
        const r = off ? 0 : st ? st.rps : live ? 0 : siteRps * (share.get(e.to) ?? 0);
        const eErr = off ? 0 : st ? st.error_pct : live ? 0 : err;
        // A failover's cables are its order: main, then backups.
        const order = src?.kind === "failover" ? s.routes.edges.filter((x) => x.from === src.id).indexOf(e) : -1;
        // A match further along says which cable is which.
        const rule = src?.kind === "condition" ? src.rules?.find((r) => r.id === e.branch) : undefined;
        const branchWord =
          src?.kind === "condition"
            ? rule
              ? ruleName(src, rule)
              : "otherwise"
            : src && src.kind === "match" && twoWay(s, src)
              ? e.branch === "else"
                ? "otherwise"
                : "if matches"
              : src?.kind === "mirror" && twoWay(s, src) && e.branch === "copy"
                ? "copy"
                : src?.kind === "ban" && e.branch === "caught"
                  ? "caught"
                  : "";
        const parts = [
          src?.kind === "splitter" ? (src.canary ? (src.canary === e.id ? "new" : "old") : `${e.weight ?? 0}%`) :src?.kind === "switch" ? (e.name ?? "") : order === 0 ? "main" : order > 0 ? `backup ${order}` : branchWord,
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
          sourceHandle: src?.kind === "condition" ? e.branch : src?.kind === "switch" ? e.id : src && twoWay(s, src) ? handleOf(src, e) : undefined,
          target: to,
          type: "topo",
          reconnectable: !opts.readOnly && !!src && forwards(src.kind) ? "target" : false,
          data: {
            rps: r,
            err: eErr,
            p95: st?.p95_ms,
            shadow,
            idle: r === 0,
            off: off || undefined,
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
            off: l.off,
            link: l,
            label: l.off ? "off" : l.match ? `if ${l.match}` : l.shadow ? `copy ${Math.round(l.share * 100)}%` : l.share < 0.999 ? `${Math.round(l.share * 100)}%` : undefined,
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
      // A step the site's cable does not lead to lights only its own cables: not the site, nor
      // the visitors' cable into it.
      if (!fedBySite(s).has(id)) canvas.delete(`site:${s.id}`);
    } else if (focus === `x:${s.id}:${FRONT_CABLE}`) {
      // From the site card into where its cable goes, and on from there.
      const head = s.routes.entry ?? frontOf(s)[0];
      if (head) {
        canvas.add(`site:${s.id}`);
        const c = canvasOf(head);
        if (c) canvas.add(c);
        fwd(head);
      }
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
  if ([...canvas].some((c) => c.startsWith("site:"))) canvas.add("visitors");
  return { edges, canvas };
}

/** What is wrong with a step, worth saying on the map itself. */
function stepWarning(site: ApiDomain, n: ApiNode): string | undefined {
  const outs = site.routes.edges.filter((e) => e.from === n.id);
  // Where the site's own cable goes: its first step in front, or where that cable was moved.
  const siteCable = site.routes.unplugged ? undefined : (site.routes.entry ?? frontOf(site)[0]);
  if (n.kind !== "router" && !site.routes.edges.some((e) => e.to === n.id) && n.id !== siteCable) return "not connected: draw a cable to it";
  if (n.kind === "maintenance") return outs.length ? undefined : "everyone sees the page";
  // A copy or a match further along needs both of its cables.
  if (twoWay(site, n) && outs.length) {
    const plain = outs.some((e) => !e.branch);
    const other = outs.some((e) => !!e.branch);
    if (n.kind === "mirror" && !plain) return "requests stop here: add the way on";
    if (n.kind === "mirror" && !other) return "add the copy cable";
    if (n.kind === "match" && !plain) return "add where matches go";
    if (n.kind === "match" && !other) return "everything goes this way: add one for the rest";
    if (n.kind === "ban" && !plain) return "everyone else stops here: add the way on";
  }
  if (forwards(n.kind) && n.kind !== "router" && outs.length === 0) return n.kind === "mirror" ? "copies to nothing" : "sends nowhere";
  if (n.kind === "switch" && !outs.some((e) => e.id === n.active)) return "no exit picked: traffic stops";
  if (n.kind === "failover" && outs.length === 1) return "add a backup cable";
  if (n.kind === "balance" && outs.length === 1) return "add a second cable";
  if (n.kind === "login" && n.auth) {
    if (n.auth.kind === "basic" && !n.auth.users.length) return "add a person";
    if (n.auth.kind === "api_key" && !n.auth.api_keys.length) return "make a key";
    if (n.auth.kind === "jwt" && !n.auth.jwt?.jwks_url) return "add the JWKS URL";
  } else if (n.kind === "login" && !n.has_login && !n.login_password) return "set a password";
  if (n.kind === "static" && !n.folder) return "pick a folder";
  if (n.kind === "forward_auth" && !n.address) return "write the address to ask";
  if (n.kind === "client_cert" && !n.ca_pem) return "paste your CA";
  if (n.kind === "alert" && (n.alert_via === "telegram" ? !(n.has_secret || n.secret) || !n.chat_id : !n.address)) return "say where to send";
  if ((n.kind === "signed" || n.kind === "webhook") && !n.has_secret && !n.secret) return "set the key";
  if (n.kind === "geo" && n.geo?.mode === "allow" && !n.geo.block_countries.length) return "lets nobody in: list countries";
  if (n.kind === "condition") {
    if (!n.rules?.length) return "add a rule";
    const lost = n.rules.find((r) => !r.state && !outs.some((e) => e.branch === r.id));
    if (lost) return `${ruleName(n, lost)} goes nowhere: draw its cable`;
    if (!outs.some((e) => e.branch === "else")) return "the rest go nowhere: draw the else cable";
    return undefined;
  }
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
  if (t.kind === "mock" || t.kind === "redirect" || t.kind === "static") return "Answered by Ayana";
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
  // A destination pretended down, or switched off: a split or a balancer leaves it out.
  const isDown = (id: string) => {
    const n = nodes.get(id);
    return !!n && (n.state === "block" || (isEnd(n.kind) && (!!n.state || (!!down?.size && down.has(targetKeyOf(site, n) ?? "")))));
  };
  const go = (id: string, share: number, depth: number) => {
    if (depth > 32) return;
    m.set(id, Math.min(1, (m.get(id) ?? 0) + share));
    const n = nodes.get(id)!;
    const outs = site.routes.edges.filter((x) => x.from === id);
    // Switched off: nothing goes on (block), or everything takes one cable (pass).
    if (n.kind !== "router" && n.state === "block") return;
    if (n.kind !== "router" && n.state === "pass") {
      const way = passWay(site, n);
      for (const e of outs) go(e.to, e === way ? share : 0, depth + 1);
      return;
    }
    if (n.kind === "switch") {
      for (const e of outs) go(e.to, e.id === n.active ? share : 0, depth + 1);
      return;
    }
    if (n.kind === "condition") {
      // Which rule a request fits is only known on the edge: the rules' cables are drawn idle.
      for (const e of outs) go(e.to, e.branch === "else" ? share : 0, depth + 1);
      return;
    }
    const upWeight = n.kind === "splitter" ? outs.filter((e) => !isDown(e.to)).reduce((a, e) => a + (e.weight ?? 0), 0) : 0;
    // Failover: the first cable whose end is up takes it all. Balance: the ones up share it.
    const live = outs.filter((e) => !isDown(e.to));
    const firstUp = live[0]?.id;
    const mid = twoWay(site, n);
    for (const e of outs) {
      // Only requests that carry the header take a match branch: unknown, so drawn idle. Further
      // along a route, a match's else cable and a copy's way on carry what came in.
      const intoMatchOffRouter = nodes.get(e.to)?.kind === "match" && n.kind === "router";
      const next =
        intoMatchOffRouter || n.kind === "maintenance" || (n.kind === "ban" && e.branch === "caught")
          ? 0
          : n.kind === "match"
            ? mid && (e.branch === "else" || outs.length === 1)
              ? share
              : 0
            : n.kind === "splitter"
              ? isDown(e.to) || upWeight === 0
                ? 0
                : share * ((e.weight ?? 0) / upWeight)
              : n.kind === "mirror"
                ? mid && e.branch !== "copy"
                  ? share
                  : share * ((n.sample_rate_pct ?? 0) / 100)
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
  // Every request passes the steps in front of the router. When the site's cable was moved to
  // another step or end (routes.entry), requests start there instead, and may never see the router.
  const entry = site.routes.entry && !site.routes.unplugged ? nodes.get(site.routes.entry) : undefined;
  if (entry) {
    go(entry.id, 1, 0);
    return m;
  }
  for (const id of frontOf(site)) m.set(id, 1);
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
  if (main.kind === "switch") {
    if (d.routes.edges.some((e) => e.from === main.id && targetKeyOf(d, d.routes.nodes.find((n) => n.id === e.to)!) === t.key)) return { error: `${siteName(site.host)} already has an exit to ${t.label}.` };
    node.x = main.x + 240;
    node.y = Math.max(main.y, ...d.routes.nodes.filter((n) => d.routes.edges.some((e) => e.from === main.id && e.to === n.id)).map((n) => n.y)) + 110;
    d.routes.nodes.push(node);
    const id = uid("e");
    if (!d.routes.edges.some((e) => e.from === main.id)) main.active = id;
    d.routes.edges.push({ id, from: main.id, to: node.id });
    return { site: d };
  }
  if (main.kind === "splitter") {
    if (d.routes.edges.some((e) => e.from === main.id && targetKeyOf(d, d.routes.nodes.find((n) => n.id === e.to)!) === t.key)) return { error: `${siteName(site.host)} already sends traffic to ${t.label}.` };
    node.x = main.x + 240;
    node.y = Math.max(...d.routes.nodes.filter((n) => d.routes.edges.some((e) => e.from === main.id && e.to === n.id)).map((n) => n.y)) + 110;
    d.routes.nodes.push(node);
    d.routes.edges.push({ id: uid("e"), from: main.id, to: node.id, weight: 0 });
    evenWeights(d.routes.edges.filter((e) => e.from === main.id));
    return { site: d };
  }
  if (isEnd(main.kind)) {
    if (targetKeyOf(d, main) === t.key) return { error: `${siteName(site.host)} already sends all its traffic to ${t.label}.` };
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
  return { error: `${siteName(site.host)} has a custom route here. Open its routes to connect ${t.label}.` };
}

/**
 * Stop sending a site's traffic to a target: its cables there go, and nothing else. The steps
 * that sent there stay, waiting for a new cable (the map says they send nowhere).
 */
export function disconnect(site: ApiDomain, targetKey: string): ApiDomain {
  const d = clone(site);
  const ends = new Set(d.routes.nodes.filter((n) => isEnd(n.kind) && targetKeyOf(d, n) === targetKey).map((n) => n.id));
  d.routes.edges = d.routes.edges.filter((e) => !ends.has(e.to));
  dropUnusedServiceEnds(d, ends);
  rebalance(d);
  return d;
}

/**
 * Of these ends, those that point at a registered service and that nothing reaches any more
 * leave the routes: the service itself stays on the map, shared, so nothing visible goes. Every
 * other end (an address, a tunnel, a fixed answer, a redirect) stays, not connected.
 */
function dropUnusedServiceEnds(d: ApiDomain, ids: Iterable<string>) {
  const gone = new Set<string>();
  for (const id of ids) {
    const n = d.routes.nodes.find((x) => x.id === id);
    if (n?.kind === "upstream" && n.service_id && id !== d.routes.entry && !d.routes.edges.some((e) => e.to === id || e.from === id)) gone.add(id);
  }
  if (gone.size) d.routes.nodes = d.routes.nodes.filter((n) => !gone.has(n.id));
}

/* ---------------- route steps, edited on the main map ---------------- */

export type StepKind =
  | "splitter"
  | "switch"
  | "match"
  | "mirror"
  | "chaos"
  | "static"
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
  | "waitroom"
  | "firewall"
  | "geo"
  | "clean"
  | "ban"
  | "cors"
  | "body_limit"
  | "compress"
  | "allow"
  | "query"
  | "signed"
  | "webhook"
  | "queue"
  | "forward_auth"
  | "client_cert"
  | "tap"
  | "alert"
  | "bot_check"
  | "images"
  | "condition"
  | "https";

export const stepDefaults: Record<StepKind, Partial<ApiNode>> = {
  https: {},
  queue: { max_active: 50, timeout_ms: 2000 },
  forward_auth: { copy_headers: ["Remote-User", "Remote-Email"] },
  client_cert: {},
  tap: {},
  alert: { alert_via: "webhook", error_percent: 20 },
  bot_check: { allow_crawlers: true },
  images: { webp: true, max_width: 1920, quality: 80 },
  signed: {},
  webhook: { scheme: "github" },
  allow: { allow_ips: ["192.168.0.0/16"] },
  query: { remove_query: ["utm_*"] },
  ban: { ban_minutes: 30, ban_strikes: 0, ban_tarpit_sec: 0 },
  cors: { cors_origins: ["https://app.example.com"], cors_credentials: false },
  body_limit: { max_body_kb: 1024 },
  compress: {},
  condition: { rules: [{ id: "r1", match: [], steps: [] }] },
  firewall: { waf: { mode: "prevention", ruleset: "owasp-crs-v4", paranoia: 1, anomaly_threshold: 5, exclusions: [] } },
  geo: { geo: { mode: "block", block_countries: [], block_asn: [], allow_ips: [] } },
  clean: { masking: { mask_pii: true, mask_cards: true, mask_tokens: true } },
  body_rewrite: { body_rules: [] },
  tunnel: { tunnel_id: "tun_dev" },
  splitter: {},
  switch: {},
  match: { header: "X-Dev-Route", value: "dev" },
  mirror: { sample_rate_pct: 10 },
  chaos: { latency_ms: 800, error_rate_pct: 5, error_status: 503 },
  static: {},
  mock: { mock_status: 200, mock_body: `{ "ok": true }`, mock_content_type: "application/json" },
  redirect: { redirect_url: "https://", redirect_code: 301, keep_path: true },
  rewrite: { strip_prefix: "/api" },
  headers: { set_response_headers: { "X-Frame-Options": "DENY" }, remove_response_headers: ["Server"] },
  failover: {},
  balance: { balance: "round_robin" },
  retry: { retries: 2, timeout_ms: 5000 },
  limit: { limit_rps: 5, limit_burst: 10 },
  login: { auth: { kind: "basic", realm: "Restricted", users: [], api_header: "X-API-Key", api_keys: [], skip_paths: [] } },
  cache: { cache_ttl_s: 300 },
  maintenance: { mock_body: "We are doing some maintenance and will be back shortly.", allow_ips: [] },
  waitroom: { max_active: 200 },
};

export const stepWord: Record<StepKind, string> = {
  https: "an HTTPS step",
  splitter: "a split",
  switch: "a switch",
  match: "a match",
  mirror: "a shadow copy",
  chaos: "a fault",
  static: "static files",
  mock: "a fixed response",
  redirect: "a redirect",
  tunnel: "a local tunnel",
  rewrite: "a path rewrite",
  headers: "a headers step",
  body_rewrite: "a body rewrite",
  failover: "a failover",
  balance: "a load balancer",
  retry: "a retry",
  limit: "a rate limit",
  login: "a login",
  cache: "a cache",
  maintenance: "a maintenance page",
  waitroom: "a waiting room",
  firewall: "a firewall",
  geo: "a countries step",
  clean: "a clean-errors step",
  ban: "a ban",
  cors: "a CORS step",
  body_limit: "a size limit",
  compress: "a compression step",
  allow: "an address list",
  query: "a query step",
  signed: "a signed-links step",
  webhook: "a webhook check",
  queue: "a queue",
  forward_auth: "a sign-in server check",
  client_cert: "a client certificate check",
  tap: "a tap",
  alert: "an alert",
  bot_check: "a bot check",
  images: "an image step",
  condition: "a condition",
};

/**
 * What the "add a step" menus offer. Most are one kind each; the matches are one kind
 * ("match") that compares different things.
 */
export type StepChoice =
  | "splitter"
  | "switch"
  | "match"
  | "match_path"
  | "match_method"
  | "match_query"
  | "match_ip"
  | "match_country"
  | "match_schedule"
  | "match_origin"
  | "mirror"
  | "chaos"
  | "static"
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
  | "waitroom"
  | "firewall"
  | "geo"
  | "clean"
  | "ban"
  | "cors"
  | "body_limit"
  | "compress"
  | "allow"
  | "query"
  | "signed"
  | "webhook"
  | "queue"
  | "forward_auth"
  | "client_cert"
  | "tap"
  | "alert"
  | "bot_check"
  | "images"
  | "secure_headers"
  | "condition"
  | "https";

/** The headers a site usually wants on every answer: a headers step with them filled in. */
export const SECURE_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "SAMEORIGIN",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  "Cross-Origin-Opener-Policy": "same-origin",
};

export const stepChoices: Record<StepChoice, { kind: StepKind; props: Partial<ApiNode> }> = {
  https: { kind: "https", props: {} },
  secure_headers: { kind: "headers", props: { set_response_headers: SECURE_HEADERS, remove_response_headers: ["Server", "X-Powered-By"] } },
  ban: { kind: "ban", props: {} },
  cors: { kind: "cors", props: {} },
  body_limit: { kind: "body_limit", props: {} },
  compress: { kind: "compress", props: {} },
  allow: { kind: "allow", props: {} },
  query: { kind: "query", props: {} },
  signed: { kind: "signed", props: {} },
  webhook: { kind: "webhook", props: {} },
  queue: { kind: "queue", props: {} },
  forward_auth: { kind: "forward_auth", props: {} },
  client_cert: { kind: "client_cert", props: {} },
  tap: { kind: "tap", props: {} },
  alert: { kind: "alert", props: {} },
  bot_check: { kind: "bot_check", props: {} },
  images: { kind: "images", props: {} },
  condition: { kind: "condition", props: {} },
  firewall: { kind: "firewall", props: {} },
  geo: { kind: "geo", props: {} },
  clean: { kind: "clean", props: {} },
  splitter: { kind: "splitter", props: {} },
  switch: { kind: "switch", props: {} },
  match: { kind: "match", props: { match_on: "header", header: "X-Dev-Route", value: "dev" } },
  match_path: { kind: "match", props: { match_on: "path", header: undefined, value: "/api" } },
  match_method: { kind: "match", props: { match_on: "method", header: undefined, value: "POST,PUT,PATCH,DELETE" } },
  match_query: { kind: "match", props: { match_on: "query", header: "preview", value: "" } },
  match_ip: { kind: "match", props: { match_on: "ip", header: undefined, value: "10.0.0.0/8" } },
  match_country: { kind: "match", props: { match_on: "country", header: undefined, value: "ID" } },
  match_schedule: { kind: "match", props: { match_on: "schedule", header: undefined, value: undefined, days: [1, 2, 3, 4, 5], time_from: "09:00", time_to: "17:00", tz: "Asia/Jakarta" } },
  match_origin: { kind: "match", props: { match_on: "origin", header: undefined, value: "tunnel", conn_from: undefined, tunnel_from: undefined } },
  mirror: { kind: "mirror", props: {} },
  chaos: { kind: "chaos", props: {} },
  static: { kind: "static", props: {} },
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

/** What a match on origin calls each place a request can come from. */
export const originWord: Record<string, string> = { tunnel: "tunnel", lan: "LAN", local: "this machine", internet: "the internet" };

/** What a match compares, in a few words: "X-Dev-Route: dev", "path /api", "Mon–Fri 09:00–17:00", "from tunnel". */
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
    case "origin": {
      const kinds = (n.value ?? "")
        .split(",")
        .map((k) => k.trim().toLowerCase())
        .filter(Boolean)
        .map((k) => (k === "tunnel" && n.tunnel_from?.length ? `tunnel ${n.tunnel_from.join(", ")}` : k === "address" ? ((n.conn_from ?? []).join(", ") || "an address") : (originWord[k] ?? k)));
      return `from ${kinds.join(", ") || "…"}`;
    }
    default:
      return `${n.header ?? "header"}: ${n.value ?? ""}`;
  }
}

/** The decoy paths a ban step watches when it names none (pkg/config BanDefaultPaths). */
export const BAN_PATHS = ["/.env*", "/.git/*", "/.svn/*", "/.aws/*", "/.ssh/*", "/.DS_Store", "/phpmyadmin*", "/pma/*", "/cgi-bin/*", "/actuator/*", "/server-status"];

/** Whether a path is one of the patterns, as the edge reads them: "/api" covers /api and below, "/a*" any start, "/" everything. */
export function pathHits(path: string, patterns: string[]): boolean {
  return patterns.some((p) => {
    if (p === "/") return true;
    if (p.endsWith("*")) return path.startsWith(p.slice(0, -1));
    const base = p.replace(/\/$/, "");
    return path === base || path.startsWith(`${base}/`);
  });
}

const sizeText = (kb: number) => (kb >= 1024 * 1024 && kb % (1024 * 1024) === 0 ? `${kb / 1024 / 1024} GB` : kb >= 1024 && kb % 1024 === 0 ? `${kb / 1024} MB` : `${kb} KB`);

const ttlText = (s: number) => (s >= 3600 && s % 3600 === 0 ? `${s / 3600} h` : s >= 60 && s % 60 === 0 ? `${s / 60} min` : `${s} s`);

/** A route step's name on the map and in lists. */
export function stepLabel(n: ApiNode): string {
  switch (n.kind) {
    case "splitter":
      return n.canary ? "Canary" : "Split";
    case "switch":
      return "Switch";
    case "match":
      return `If ${matchLabel(n)}`;
    case "mirror":
      return `Copy ${n.sample_rate_pct ?? 0}%`;
    case "chaos":
      return `Fault${n.latency_ms ? ` +${n.latency_ms} ms` : ""}`;
    case "static":
      return `Files · ${n.folder || "?"}`;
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
      return `Limit ${n.limit_rps ?? 0}/s${n.limit_key === "api_key" ? " per key" : n.limit_key === "header" ? ` per ${n.limit_header ?? "header"}` : ""}`;
    case "login": {
      const a = n.auth;
      if (!a) return `Login · ${n.login_user ?? ""}`;
      if (a.kind === "api_key") return `Login · ${a.api_keys.length} ${a.api_keys.length === 1 ? "key" : "keys"}`;
      if (a.kind === "jwt") return "Login · JWT";
      return `Login · ${a.users.length === 1 ? a.users[0].name : `${a.users.length} people`}`;
    }
    case "firewall":
      return `Firewall · ${n.waf?.mode === "detection" ? "watching" : "blocking"}`;
    case "geo": {
      const cs = n.geo?.block_countries ?? [];
      const list = cs.length > 3 ? `${cs.slice(0, 3).join(", ")} +${cs.length - 3}` : cs.join(", ");
      return n.geo?.mode === "allow" ? `Only ${list || "…"}` : cs.length || n.geo?.block_asn.length ? `Not ${list || `${n.geo?.block_asn.length} networks`}` : "Countries";
    }
    case "clean":
      return "Clean errors";
    case "ban":
      return `Ban · ${n.ban_minutes ? `${n.ban_minutes} min` : "30 min"}`;
    case "cors": {
      const k = n.cors_origins?.length ?? 0;
      return `CORS · ${k} ${k === 1 ? "origin" : "origins"}`;
    }
    case "body_limit":
      return `Body ≤ ${sizeText(n.max_body_kb ?? 0)}`;
    case "compress":
      return "Compress";
    case "allow": {
      const k = n.allow_ips?.length ?? 0;
      return `Only ${k === 1 ? n.allow_ips![0] : `${k} addresses`}`;
    }
    case "query": {
      const k = Object.keys(n.set_query ?? {}).length + (n.remove_query?.length ?? 0);
      return `Query · ${k}`;
    }
    case "queue":
      return `Queue · ${n.max_active ?? 0}`;
    case "tap":
      return "Tap";
    case "alert":
      return `Alert · ${{ webhook: "webhook", discord: "Discord", telegram: "Telegram" }[n.alert_via ?? "webhook"]}`;
    case "bot_check":
      return "Bot check";
    case "images":
      return n.max_width ? `Images · ${n.max_width}px` : "Images";
    case "forward_auth":
      return "Sign-in server";
    case "client_cert":
      return "Client certificate";
    case "signed":
      return "Signed links";
    case "webhook":
      return `Webhook · ${{ github: "GitHub", stripe: "Stripe", midtrans: "Midtrans", hmac: "HMAC" }[n.scheme ?? "hmac"]}`;
    case "https":
      return "HTTPS";
    case "port":
      return "Group port";
    case "condition": {
      const k = n.rules?.length ?? 0;
      return `Condition · ${k} ${k === 1 ? "rule" : "rules"}`;
    }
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
    case "condition":
    case "switch":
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
    case "query":
      return "change";
    case "allow":
    case "signed":
    case "webhook":
    case "forward_auth":
    case "client_cert":
    case "tap":
    case "alert":
    case "bot_check":
    case "images":
    case "queue":
    case "limit":
    case "login":
    case "cache":
    case "waitroom":
    case "maintenance":
    case "firewall":
    case "geo":
    case "clean":
    case "ban":
    case "body_limit":
    case "https":
      return "guard";
    case "cors":
    case "compress":
      return "change";
    case "chaos":
      return "fault";
    default:
      return "answer";
  }
}

/** Steps put in front of the everyday route when added (they pass traffic on). */
const inFront: StepKind[] = ["splitter", "switch","chaos", "rewrite", "headers", "body_rewrite", "failover", "balance", "retry", "limit", "login", "cache", "maintenance", "waitroom", "firewall", "geo", "clean", "ban", "cors", "body_limit", "compress", "allow", "query", "signed", "webhook", "queue", "forward_auth", "client_cert", "tap", "alert", "bot_check", "images", "condition", "https"];
/** Steps added from a site's menu in front of the router, for every request of the site. */
const siteWide: StepKind[] = ["limit", "login", "cache", "firewall", "geo", "clean", "cors", "body_limit", "compress", "allow", "query", "signed", "webhook", "queue", "forward_auth", "client_cert", "tap", "alert", "bot_check", "images", "https"];
export const isSiteWide = (k: StepKind) => siteWide.includes(k);
/** One-way steps: one cable out; only these may stand in front of the router (validate.go oneWay). */
export const oneWay = (k: ApiNode["kind"]) =>
  ["chaos", "rewrite", "headers", "body_rewrite", "retry", "limit", "login", "cache", "maintenance", "waitroom", "firewall", "geo", "clean", "port", "cors", "body_limit", "compress", "allow", "query", "signed", "webhook", "queue", "forward_auth", "client_cert", "tap", "alert", "bot_check", "images", "https"].includes(k);

/** A new port step: a group block's way in or out on the map (it passes requests on untouched). */
export function addPort(site: ApiDomain): { site: ApiDomain; nodeId: string } {
  const d = clone(site);
  const id = uid("port");
  d.routes.nodes.push({ id, kind: "port", x: 0, y: 0 });
  return { site: d, nodeId: id };
}

/**
 * How a step can be switched off, as the edge does it (steps.go, passBy and switchedOff):
 * "pass" lets requests through as if it weren't there, "block" stops them with 503. Some have
 * one way only: a copy straight off the router is not on the request's way (off: no copies),
 * a maintenance page off is just no page, an end has nothing after it to pass to.
 */
export function offWays(site: ApiDomain, n: ApiNode): ApiStepState[] {
  if (isEnd(n.kind)) return ["block"];
  if (n.kind === "maintenance" || n.kind === "https") return ["pass"];
  if (n.kind === "switch") return ["block"]; // it only points: "as if it weren't there" would mean nothing
  if (n.kind === "mirror" && offRouter(site, n.id)) return ["pass"];
  return ["pass", "block"];
}

/** What "off" means for one step, in a few words, for its caption on the map. */
export function offWord(site: ApiDomain, n: ApiNode): string {
  if (n.state === "block") return isEnd(n.kind) ? "off · gets nothing" : "off · stops traffic";
  if (n.state !== "pass") return "";
  if (n.kind === "mirror") return "off · no copies";
  if (n.kind === "maintenance") return "off · no page";
  if (n.kind === "https") return "off · plain HTTP";
  if (n.kind === "condition") return "off · all take else";
  if (n.kind === "match") return "off · matches nothing";
  if (n.kind === "splitter" || n.kind === "balance") {
    const to = passCable(site, n);
    const t = to && site.routes.nodes.find((x) => x.id === to.to);
    return t ? `off · all to ${stepLabelShort(site, t)}` : "off · lets traffic through";
  }
  return "off · lets traffic through";
}

/**
 * The one cable everything takes past a step switched off and passing (steps.go, passBy);
 * undefined when nothing goes on (a copy straight off the router: it only stops copying).
 */
export function passWay(site: ApiDomain, n: ApiNode): ApiEdge | undefined {
  const outs = site.routes.edges.filter((e) => e.from === n.id);
  switch (n.kind) {
    case "match":
      return outs.find((e) => e.branch === "else") ?? outs[0];
    case "condition":
      return outs.find((e) => e.branch === "else");
    case "mirror":
      return offRouter(site, n.id) ? undefined : outs.find((e) => !e.branch);
    case "ban":
      return outs.find((e) => !e.branch); // everyone goes on; the caught cable is for nobody now
    case "splitter":
    case "balance":
      return passCable(site, n);
    case "switch":
      return outs.find((e) => e.id === n.active);
  }
  return outs[0];
}

/** The cable a split or a balancer switched off (passing) sends everything down. */
export function passCable(site: ApiDomain, n: ApiNode): ApiEdge | undefined {
  const outs = site.routes.edges.filter((e) => e.from === n.id);
  return outs.find((e) => e.id === n.pass_to) ?? (n.kind === "splitter" ? [...outs].sort((a, b) => (b.weight ?? 0) - (a.weight ?? 0))[0] : outs[0]);
}

const stepLabelShort = (site: ApiDomain, n: ApiNode) =>
  n.kind === "upstream" ? (n.service_id ?? strip(n.address ?? "").split("/")[0]) : n.kind === "tunnel" ? (n.tunnel_id ?? "tunnel") : stepLabel(n);
/** Steps with several cables out, every one a way the request can go. */
export const manyOut = (k: ApiNode["kind"]) => k === "splitter" || k === "switch" || k === "failover" || k === "balance";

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

/** A step's settings without what makes it this step on the map (its id, kind and place): a loose step's props. */
export function propsOf(n: ApiNode): Partial<ApiNode> {
  const p: Partial<ApiNode> = { ...n };
  delete p.id;
  delete p.kind;
  delete p.x;
  delete p.y;
  delete p.active; // names one of its cables, which a loose step does not take along
  delete p.schedule; // so do its times
  delete p.canary; // and its new version
  return p;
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
  if (draft.kind === "switch") node.active = d.routes.edges.find((e) => e.from === node.id)?.id;
  return { site: d, nodeId: node.id };
}

/** Nodes that pass traffic on (and so can have cables leaving them). */
export const forwards = (k: ApiNode["kind"]) => k === "router" || k === "match" || k === "mirror" || k === "port" || inFront.includes(k as StepKind);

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

  // HTTPS: one per site, first in line (it happens before anything is read).
  if (kind === "https") {
    if (site.host === ANY_HOST) return { error: "Other sites can't have HTTPS: there is no name to get a certificate for." };
    if (d.routes.nodes.some((n) => n.kind === "https")) return { error: `${site.host} already has an HTTPS step.` };
    if (d.pipeline?.tls) d.pipeline.tls.as_step = true;
    putFirst(d, node);
    return { site: d, nodeId: node.id };
  }

  // A rate limit, a login, a cache, a firewall, countries, cleaning errors: for the whole site,
  // at the end of the line in front of the router (what is already there runs first).
  if (siteWide.includes(kind)) {
    d.routes.nodes.push(node);
    const into = d.routes.edges.find((e) => e.to === router.id);
    if (into) into.to = node.id;
    d.routes.edges.push({ id: uid("e"), from: node.id, to: router.id });
    return { site: d, nodeId: node.id };
  }

  if (inFront.includes(kind)) {
    if (main?.n.kind === kind && manyOut(kind)) return { error: `${siteName(site.host)} already has ${stepWord[kind]} up front. Drag a cable from it to add a branch.` };
    d.routes.nodes.push(node);
    if (main) {
      main.e.to = node.id;
      // What went on before is the condition's "else": the rest keep going there.
      const onward: ApiEdge = { id: uid("e"), from: node.id, to: main.n.id, weight: kind === "splitter" ? 100 : undefined, ...(kind === "condition" ? { branch: "else" } : {}) };
      d.routes.edges.push(onward);
      // A new switch points where traffic already went, so adding it moves nothing.
      if (kind === "switch") node.active = onward.id;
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
    case "static":
    case "mock":
    case "redirect":
      d.routes.nodes.push(node);
      if (main) {
        // It takes everyday traffic; the old route stays on the map, not connected.
        d.routes.edges = d.routes.edges.filter((e) => e !== main.e);
        d.routes.edges.push({ id: uid("e"), from: router.id, to: node.id });
        dropUnusedServiceEnds(d, [main.n.id]);
        return { site: d, nodeId: node.id };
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
  const edit = (ns: ApiNode[]): ApiNode[] =>
    ns.map((n) => {
      const m = n.id === nodeId ? { ...n, ...patch } : n;
      return m.rules ? { ...m, rules: m.rules.map((r) => ({ ...r, match: edit(r.match), steps: edit(r.steps) })) } : m;
    });
  d.routes.nodes = edit(d.routes.nodes);
  return d;
}

/* ---------------- a condition: rules, each with its own cable ---------------- */

/** Where a step sits inside a condition: which rule, and whether it is what the rule checks or what it does. */
export type Part = "match" | "steps";
/** Which part of a rule a step goes in: match steps are what it checks; one-way steps what it does. */
export const partFor = (k: ApiNode["kind"]): Part | null => (k === "match" ? "match" : oneWay(k) && k !== "https" ? "steps" : null);

/** Every step of a site, those inside conditions too, with the condition and rule each is in. */
export function eachStep(site: ApiDomain): { node: ApiNode; parent?: ApiNode; rule?: ApiRule; part?: Part }[] {
  const out: { node: ApiNode; parent?: ApiNode; rule?: ApiRule; part?: Part }[] = [];
  for (const n of site.routes.nodes) {
    out.push({ node: n });
    for (const r of n.rules ?? []) {
      for (const m of r.match) out.push({ node: m, parent: n, rule: r, part: "match" });
      for (const s of r.steps) out.push({ node: s, parent: n, rule: r, part: "steps" });
    }
  }
  return out;
}

/** A step by id, wherever it is: on the routes or inside a condition's rule. */
export const findStep = (site: ApiDomain, id: string) => eachStep(site).find((x) => x.node.id === id);

/** Take a step out of the rule it is in. */
function pluck(d: ApiDomain, id: string): ApiNode | undefined {
  const at = findStep(d, id);
  if (!at?.rule || !at.part) return undefined;
  const list = at.rule[at.part];
  list.splice(list.indexOf(at.node), 1);
  return at.node;
}

const ruleOf = (d: ApiDomain, condId: string, ruleId: string) => findStep(d, condId)?.node.rules?.find((r) => r.id === ruleId);

/**
 * Put a step into one of a condition's rules, at position `index` of its part: a match step
 * becomes something the rule checks, a one-way step something it does. A step from the routes
 * leaves its place there the way removing it does (its cables go, nothing is joined up in its
 * place); one in another rule moves.
 */
export function putInside(site: ApiDomain, condId: string, ruleId: string, stepId: string, index?: number): { site: ApiDomain } | { error: string } {
  if (condId === stepId) return { error: "A condition can't go inside itself." };
  const at = findStep(site, stepId);
  if (!at) return { error: "That step is gone." };
  const part = partFor(at.node.kind);
  if (!part) return { error: notInRule(at.node.kind) };
  let d = clone(site);
  let node: ApiNode | undefined;
  let from: { rule: string; index: number } | undefined;
  if (at.rule) {
    from = { rule: at.rule.id, index: at.rule[at.part!].findIndex((x) => x.id === stepId) };
    node = pluck(d, stepId);
  } else {
    node = JSON.parse(JSON.stringify(at.node)) as ApiNode;
    d = removeStep(d, stepId);
  }
  const rule = ruleOf(d, condId, ruleId);
  if (!node || !rule) return { error: "That rule is gone." };
  const list = rule[part];
  let i = index ?? list.length;
  // Moving down within the same list: the gap it left shifts the place by one.
  if (from && from.rule === ruleId && at.parent?.id === condId && from.index < i) i -= 1;
  list.splice(Math.max(0, Math.min(i, list.length)), 0, node);
  return { site: d };
}

const notInRule = (k: ApiNode["kind"]) =>
  `${stepWord[k as StepKind] ?? "That step"} can't go in a rule: a rule checks match steps (a path, a header, a country…) and does steps with one way on (headers, a limit, a login…). Its cable is where it goes.`;

/** A step from inside a condition back on the routes, not connected yet. */
export function takeOut(site: ApiDomain, stepId: string): { site: ApiDomain } | { error: string } {
  const d = clone(site);
  const node = pluck(d, stepId);
  if (!node) return { error: "That step is not inside a condition." };
  d.routes.nodes.push(node);
  return { site: d };
}

/** Put a step (one that belongs nowhere now) into a condition's rule, in the part its kind goes in. */
export function insertStep(site: ApiDomain, condId: string, ruleId: string, node: ApiNode, index?: number): { site: ApiDomain } | { error: string } {
  const part = partFor(node.kind);
  if (!part) return { error: notInRule(node.kind) };
  const d = clone(site);
  const rule = ruleOf(d, condId, ruleId);
  if (!rule) return { error: "That rule is gone." };
  rule[part].splice(Math.max(0, Math.min(index ?? rule[part].length, rule[part].length)), 0, node);
  return { site: d };
}

/** A new step, made straight inside a rule (its "+" buttons). */
export function newInside(site: ApiDomain, condId: string, ruleId: string, choice: StepChoice): { site: ApiDomain } | { error: string } {
  const { kind, props } = stepChoices[choice];
  return insertStep(site, condId, ruleId, { id: uid(kind), kind, x: 0, y: 0, ...stepDefaults[kind], ...props });
}

/** A new, empty rule at the bottom of a condition (above "else"). */
export function addRule(site: ApiDomain, condId: string): ApiDomain {
  const d = clone(site);
  const c = findStep(d, condId)?.node;
  if (!c) return d;
  const taken = new Set((c.rules ?? []).map((r) => r.id));
  let i = (c.rules?.length ?? 0) + 1;
  while (taken.has(`r${i}`)) i++;
  c.rules = [...(c.rules ?? []), { id: `r${i}`, match: [], steps: [] }];
  return d;
}

/** Take a rule out of a condition, with what is in it; its cable goes too (what it led to stays). */
export function removeRule(site: ApiDomain, condId: string, ruleId: string): ApiDomain {
  const d = clone(site);
  const c = findStep(d, condId)?.node;
  if (!c?.rules) return d;
  c.rules = c.rules.filter((r) => r.id !== ruleId);
  const cut = d.routes.edges.filter((e) => e.from === condId && e.branch === ruleId).map((e) => e.to);
  d.routes.edges = d.routes.edges.filter((e) => !(e.from === condId && e.branch === ruleId));
  dropUnusedServiceEnds(d, cut);
  return d;
}

/** Move a rule up or down: rules are tried top to bottom. */
export function moveRule(site: ApiDomain, condId: string, ruleId: string, to: number): ApiDomain {
  const d = clone(site);
  const c = findStep(d, condId)?.node;
  if (!c?.rules) return d;
  const from = c.rules.findIndex((r) => r.id === ruleId);
  if (from < 0) return d;
  const [r] = c.rules.splice(from, 1);
  c.rules.splice(Math.max(0, Math.min(to > from ? to - 1 : to, c.rules.length)), 0, r);
  return d;
}

/** Change one rule (its name, or switch it off). */
export function updateRule(site: ApiDomain, condId: string, ruleId: string, patch: Partial<ApiRule>): ApiDomain {
  const d = clone(site);
  const r = ruleOf(d, condId, ruleId);
  if (r) Object.assign(r, patch);
  if (r && !r.state) delete r.state;
  return d;
}

/** What a rule is called on the map: its name, or "Rule 2". */
export const ruleName = (c: ApiNode, r: ApiRule) => r.name || `Rule ${(c.rules ?? []).indexOf(r) + 1}`;

/** Take a step out of a site for good (to move it elsewhere): off the routes with its cables, or plucked from a condition. */
export function detachStep(site: ApiDomain, id: string): { site: ApiDomain; node: ApiNode } | null {
  const at = findStep(site, id);
  if (!at || at.node.kind === "router") return null;
  return { site: removeStep(site, id), node: JSON.parse(JSON.stringify(at.node)) as ApiNode };
}

/* ---------------- a match or a copy, off the router or further along ---------------- */

/** A step hanging straight off the site's router: a match there is tried first, a copy there copies everything. */
export function offRouter(d: ApiDomain, id: string): boolean {
  const r = d.routes.nodes.find((n) => n.kind === "router");
  return !!r && d.routes.edges.some((e) => e.from === r.id && e.to === id);
}

/**
 * A match or a copy further along a route: it has two cables (engine: steps.go, matchStep/mirrorStep).
 * A ban has two wherever it stands: the way on, and where the visitors it caught go (bans.go).
 */
export function twoWay(d: ApiDomain, n: ApiNode): boolean {
  return n.kind === "ban" || ((n.kind === "match" || n.kind === "mirror") && !offRouter(d, n.id));
}

/** Where a cable of a copy, a match or a ban leaves it: a copy's "copy" or "on", a match's "yes" or "else", a ban's "on" or "caught". */
export type WayHandle = "copy" | "on" | "yes" | "else" | "caught";
export function handleOf(n: ApiNode, e: ApiEdge): WayHandle {
  if (n.kind === "mirror") return e.branch === "copy" ? "copy" : "on";
  if (n.kind === "ban") return e.branch === "caught" ? "caught" : "on";
  return e.branch === "else" ? "else" : "yes";
}
const branchOfHandle = (h: WayHandle): ApiEdge["branch"] => (h === "copy" ? "copy" : h === "else" ? "else" : h === "caught" ? "caught" : undefined);

/** The cable that carries a shadow copy's copy: its "copy" cable, or its only cable off the router. */
export function isCopyCable(d: ApiDomain, e: ApiEdge): boolean {
  const f = d.routes.nodes.find((n) => n.id === e.from);
  return f?.kind === "mirror" && (e.branch === "copy" || offRouter(d, f.id));
}

const copyable = (n?: ApiNode) => n?.kind === "upstream" || n?.kind === "tunnel";

/** Switch a step on (""), or off: "pass" lets requests through as if it weren't there, "block" stops them. */
export function setStepState(site: ApiDomain, nodeId: string, state: ApiStepState): ApiDomain {
  const d = clone(site);
  const n = findStep(d, nodeId)?.node;
  if (n) {
    if (state) n.state = state;
    else delete n.state;
  }
  return d;
}

/** Ends can only be switched off by blocking: there is nothing after them to pass requests on to. */
export const canPass = (k: ApiNode["kind"]) => !isEnd(k) && k !== "router";

/**
 * A route copied from another site, as Other sites can run it: without its HTTPS step, and with
 * the cable that went through the step joined up, so the rest works as it did.
 */
export function withoutHTTPS(routes: ApiDomain["routes"]): ApiDomain["routes"] {
  const r = JSON.parse(JSON.stringify(routes)) as ApiDomain["routes"];
  const router = r.nodes.find((n) => n.kind === "router")?.id;
  for (const h of r.nodes.filter((n) => n.kind === "https")) {
    const next = r.edges.find((e) => e.from === h.id)?.to;
    r.edges = r.edges.filter((e) => e.from !== h.id && (next || e.to !== h.id)).map((e) => (e.to === h.id ? { ...e, to: next! } : e));
    if (r.entry === h.id) {
      if (next && next !== router) r.entry = next;
      else delete r.entry;
    }
    r.nodes = r.nodes.filter((n) => n.id !== h.id);
  }
  return r;
}

/**
 * Take one step out, and only that step, with the cables that came into it and went out of it.
 * Nothing is joined up in its place: what was before it and what was after it stay on the map,
 * not connected, until a cable is drawn. If the site's own cable went to it, that cable is gone
 * too, and the site is not connected until one is drawn.
 */
export function removeStep(site: ApiDomain, nodeId: string): ApiDomain {
  const d = clone(site);
  if (pluck(d, nodeId)) return d; // a step inside a condition: just that step
  const n = d.routes.nodes.find((x) => x.id === nodeId);
  if (!n || n.kind === "router") return d;
  const head = site.routes.entry ?? frontOf(site)[0];
  const after = d.routes.edges.filter((e) => e.from === nodeId).map((e) => e.to);
  d.routes.edges = d.routes.edges.filter((e) => e.from !== nodeId && e.to !== nodeId);
  d.routes.nodes = d.routes.nodes.filter((x) => x.id !== nodeId);
  // The site's cable went to it: it goes with it, and the next step in line does not take it over.
  if (head === nodeId && !site.routes.unplugged) {
    delete d.routes.entry;
    d.routes.unplugged = true;
  }
  dropUnusedServiceEnds(d, after);
  rebalance(d);
  return keepSiteCable(site, d);
}

/**
 * Draw a cable inside a site: from the router or a step to another step of the same site or
 * to a shared target. It never takes a step away, and never joins two routes into one:
 *
 * - from the router (or the last step in front of it): as connect(); a match or a copy
 *   branches off beside the everyday route
 * - from a split, a failover or a balance: one more branch
 * - from a copy or a match further along: from one of its two handles (`handle`), that cable;
 *   the one it had there is cut
 * - from a one-way step that already sends somewhere: the new cable takes the old one's place;
 *   what the old one led to stays on the map, not connected
 */
export function wire(site: ApiDomain, fromId: string, to: { nodeId: string } | { target: Target }, handle?: string | null): { site: ApiDomain } | { error: string } {
  // From the step that hands requests on to the site's routes (its cables to them are drawn
  // from it): like any one-way step, the new cable takes the old ones' place. The site's cable
  // stays where it goes; what the old cables led to stays on the map, not connected.
  const into = site.routes.edges.find((e) => e.from === fromId && site.routes.nodes.find((n) => n.id === e.to)?.kind === "router");
  if (into) {
    const d = clone(site);
    const head = frontOf(d)[0];
    if (!d.routes.unplugged && !d.routes.entry && head) d.routes.entry = head;
    const old = d.routes.edges.filter((e) => e.from === into.to).map((e) => e.to);
    d.routes.edges = d.routes.edges.filter((e) => e.id !== into.id && e.from !== into.to);
    dropUnusedServiceEnds(d, old);
    return wire(d, fromId, to, handle);
  }
  // The site's cable was removed: a new cable from the site is that cable again, to wherever it goes.
  if (site.routes.unplugged && site.routes.nodes.find((n) => n.id === fromId)?.kind === "router") return rerouteSite(site, to);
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
  if (dest.kind === "https") {
    // After the router only some requests would pass it, and HTTPS is for the whole site.
    const router = d.routes.nodes.find((n) => n.kind === "router");
    const leads = (a: string): boolean => a === fromId || d.routes.edges.some((e) => e.from === a && leads(e.to));
    const loose = !d.routes.edges.some((e) => e.from === dest!.id || e.to === dest!.id);
    if (router && leads(router.id) && !(fromId === router.id && loose)) return { error: "HTTPS is for the whole site: put its step in front of the routes." };
  }
  // Two rules of a condition may well go to the same place; anything else has one cable there.
  if (from.kind !== "condition" && d.routes.edges.some((e) => e.from === fromId && e.to === dest!.id)) return { error: "That cable is already there." };
  if (from.kind === "mirror" && offRouter(d, fromId) && !copyable(dest)) return { error: "A shadow copy goes to a service, an address or a local tunnel." };
  if (from.kind === "router") {
    // A site has one everyday route; matches and copies branch off beside it. A new everyday
    // route takes the old one's place, which stays on the map, not connected. A one-way step
    // with nothing in or out yet (a limit, a firewall…) goes in front of every route instead.
    const main = mainOf(d, from);
    const empty = !d.routes.edges.some((e) => e.from === dest!.id || e.to === dest!.id);
    if (oneWay(dest.kind) && dest.kind !== "port" && empty) {
      const into = d.routes.edges.find((e) => e.to === from.id);
      if (into) into.to = dest.id;
      d.routes.edges.push({ id: uid("e"), from: dest.id, to: from.id });
    } else if (main && dest.kind !== "match" && dest.kind !== "mirror") {
      main.e.to = dest.id;
      dropUnusedServiceEnds(d, [main.n.id]);
    } else d.routes.edges.push({ id: uid("e"), from: fromId, to: dest.id });
  } else if (from.kind === "splitter") {
    d.routes.edges.push({ id: uid("e"), from: fromId, to: dest.id, weight: 0 });
    evenWeights(d.routes.edges.filter((e) => e.from === fromId));
  } else if (from.kind === "switch") {
    // Dragged from an exit's dot: that exit now goes there. From the last dot: one more exit,
    // which gets nothing until it is picked (the first one is picked by itself).
    if (handle && d.routes.edges.some((e) => e.id === handle && e.from === fromId)) return reroute(d, handle, { nodeId: dest.id });
    const first = !d.routes.edges.some((e) => e.from === fromId);
    const id = uid("e");
    d.routes.edges.push({ id, from: fromId, to: dest.id });
    if (first) from.active = id;
  } else if (manyOut(from.kind)) {
    // Failover: the new cable is the next backup. Balance: one more to share the load.
    d.routes.edges.push({ id: uid("e"), from: fromId, to: dest.id });
  } else if (from.kind === "condition") {
    // One cable per rule, and one for the rest: drawn from that rule's dot. A new one replaces it.
    const rules = from.rules ?? [];
    const outs = d.routes.edges.filter((e) => e.from === fromId);
    const free = rules.find((r) => !outs.some((e) => e.branch === r.id))?.id ?? (outs.some((e) => e.branch === "else") ? undefined : "else");
    const branch = handle ?? free;
    if (!branch) return { error: "Every rule of this condition has its cable. Drag from a rule's dot to change where it goes." };
    if (branch !== "else" && !rules.some((r) => r.id === branch)) return { error: "That rule is gone." };
    const was = outs.find((e) => e.branch === branch);
    if (was) {
      const old = was.to;
      was.to = dest.id;
      dropUnusedServiceEnds(d, [old]);
    } else d.routes.edges.push({ id: uid("e"), from: fromId, to: dest.id, branch });
  } else if (twoWay(d, from)) {
    const outs = d.routes.edges.filter((e) => e.from === fromId);
    // Which of its two cables: the handle it was drawn from, or the one it doesn't have yet.
    const plain = from.kind === "mirror" || from.kind === "ban" ? "on" : "yes";
    const other = from.kind === "mirror" ? "copy" : from.kind === "ban" ? "caught" : "else";
    const h: WayHandle = (handle as WayHandle | null | undefined) ?? (!outs.some((e) => !e.branch) ? plain : other);
    const branch = branchOfHandle(h);
    if (branch === "copy" && !copyable(dest)) return { error: "The copy goes to a service, an address or a local tunnel. Drag from the copy handle to one of those." };
    const was = outs.find((e) => (e.branch ?? undefined) === branch);
    if (was) {
      const old = was.to;
      was.to = dest.id; // the cable it had there is cut; what it led to stays
      dropUnusedServiceEnds(d, [old]);
    } else d.routes.edges.push({ id: uid("e"), from: fromId, to: dest.id, ...(branch ? { branch } : {}) });
  } else {
    const outs = d.routes.edges.filter((e) => e.from === fromId);
    if (outs.length) {
      // One way out: the new cable takes the old one's place. What it led to stays.
      const old = outs[0].to;
      outs[0].to = dest.id;
      dropUnusedServiceEnds(d, [old]);
    } else d.routes.edges.push({ id: uid("e"), from: fromId, to: dest.id });
  }
  // A shadow copy now further along: what it already sent to is its copy (then add the way on).
  if (dest.kind === "mirror" && !offRouter(d, dest.id))
    for (const o of d.routes.edges) if (o.from === dest.id && !o.branch && copyable(d.routes.nodes.find((n) => n.id === o.to))) o.branch = "copy";
  return { site: d };
}

/**
 * Move the far end of a cable: drag it from abc-1 onto abc-2 and that branch now goes there,
 * keeping its weight. What it led to before stays on the map, not connected.
 */
export function reroute(site: ApiDomain, edgeId: string, to: { nodeId: string } | { target: Target }): { site: ApiDomain } | { error: string } {
  if (edgeId === FRONT_CABLE) return rerouteSite(site, to);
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
  if (isCopyCable(d, e) && !copyable(dest)) return { error: "A shadow copy goes to a service, an address or a local tunnel." };
  const old = e.to;
  e.to = dest.id;
  dropUnusedServiceEnds(d, [old]);
  // A shadow copy now further along: what it already sent to is its copy.
  if (dest.kind === "mirror" && !offRouter(d, dest.id))
    for (const o of d.routes.edges) if (o.from === dest.id && !o.branch && copyable(d.routes.nodes.find((n) => n.id === o.to))) o.branch = "copy";
  return { site: keepSiteCable(site, d) };
}

/** Swap which of a copy's or a match's two cables is which (the copy ↔ the way on, matches ↔ the rest). */
export function swapBranches(site: ApiDomain, nodeId: string): { site: ApiDomain } | { error: string } {
  const d = clone(site);
  const n = d.routes.nodes.find((x) => x.id === nodeId);
  if (!n || !twoWay(d, n)) return { site: d };
  const outs = d.routes.edges.filter((e) => e.from === nodeId);
  const mark = n.kind === "mirror" ? "copy" : n.kind === "ban" ? "caught" : "else";
  for (const e of outs) {
    if (e.branch) delete e.branch;
    else e.branch = mark;
  }
  const copy = outs.find((e) => e.branch === "copy");
  if (copy && !copyable(d.routes.nodes.find((x) => x.id === copy.to))) return { error: "The copy goes to a service, an address or a local tunnel, so these two can't swap." };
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
 * Remove one cable inside a site, and nothing else: a step or an end it led to stays on the
 * map, not connected, with everything after it, until a cable is drawn to it again or it is
 * removed. (A registered service stays on the map whatever happens, shared.) A split keeps its
 * other branches, their shares scaled to 100%.
 */
export function unwire(site: ApiDomain, edgeId: string): ApiDomain {
  if (edgeId === FRONT_CABLE) return cutFront(site);
  const d = clone(site);
  const e = d.routes.edges.find((x) => x.id === edgeId);
  if (!e) return d;
  d.routes.edges = d.routes.edges.filter((x) => x !== e);
  dropUnusedServiceEnds(d, [e.to]);
  rebalance(d);
  return keepSiteCable(site, d);
}

/**
 * The site's own cable goes to its first step in front of the router, which is worked out from
 * the cables there are. Cut or move one of them and that first step can change, and the site's
 * cable would jump to another step by itself. Nothing connects by itself: the cable stays where
 * it was (routes.entry), and what lost its cable stays on the map, not connected.
 */
function keepSiteCable(before: ApiDomain, after: ApiDomain): ApiDomain {
  if (before.routes.unplugged || after.routes.unplugged) return after;
  const was = before.routes.entry ?? frontOf(before)[0];
  if (!was || was === after.routes.entry || !after.routes.nodes.some((n) => n.id === was)) return after;
  if (was === frontOf(after)[0]) delete after.routes.entry;
  else after.routes.entry = was;
  return after;
}

/** The id the map gives the cable from a site card to its first step in front. */
export const FRONT_CABLE = "@front";

/** That cable as a route cable, for the cable panel: from the site to its first step in front. */
export function frontCable(site: ApiDomain): ApiEdge | undefined {
  const to = site.routes.entry ?? frontOf(site)[0];
  return to && !site.routes.unplugged ? { id: FRONT_CABLE, from: FRONT_CABLE, to } : undefined;
}

/**
 * Cut the cable from the site card to its first step in front, and nothing else: every step
 * and every other cable stays where it is. Until a cable goes from the site to that step
 * again, requests to the site go nowhere (502 site_not_connected).
 */
export function cutFront(site: ApiDomain): ApiDomain {
  const d = clone(site);
  if (frontOf(d).length || d.routes.entry) d.routes.unplugged = true;
  delete d.routes.entry;
  return d;
}

/**
 * The far end of that cable dragged onto another step or end, like any cable: requests start
 * there now (routes.entry). Every other step and cable stays where it is.
 */
function rerouteSite(site: ApiDomain, to: { nodeId: string } | { target: Target }): { site: ApiDomain } | { error: string } {
  const d = clone(site);
  let dest: ApiNode | undefined;
  if ("nodeId" in to) {
    dest = d.routes.nodes.find((n) => n.id === to.nodeId);
    if (!dest || dest.kind === "router") return { error: "That step can’t take traffic." };
  } else {
    dest = d.routes.nodes.find((n) => isEnd(n.kind) && targetKeyOf(d, n) === to.target.key);
    if (!dest) {
      dest = endNode(to.target, 240, 0) ?? undefined;
      if (!dest) return { error: "Only services and addresses can be connected here." };
      d.routes.nodes.push(dest);
    }
  }
  if (dest.id === frontOf(d)[0]) delete d.routes.entry;
  else d.routes.entry = dest.id;
  delete d.routes.unplugged;
  return { site: d };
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

/** Point a switch at one of its cables: every request takes that one from now on. */
export function setActive(site: ApiDomain, nodeId: string, edgeId: string): ApiDomain {
  return updateStep(site, nodeId, { active: edgeId });
}

/** What a switch's exit is called; empty: it goes by where it leads. */
export function nameCable(site: ApiDomain, edgeId: string, name: string): ApiDomain {
  const d = clone(site);
  const e = d.routes.edges.find((x) => x.id === edgeId);
  if (e) {
    if (name.trim()) e.name = name.trim().slice(0, 40);
    else delete e.name;
  }
  return d;
}

/**
 * After cables went: splits that lost a branch share their traffic over the ones left, in the
 * same proportions. A switch whose picked cable went points nowhere: traffic does not move to
 * another exit by itself.
 */
function rebalance(d: ApiDomain) {
  for (const n of d.routes.nodes) {
    if (n.kind === "switch" && n.active && !d.routes.edges.some((e) => e.id === n.active && e.from === n.id)) delete n.active;
    if (n.schedule) {
      // A time for an exit that is gone goes with it.
      n.schedule = n.schedule.filter((t) => d.routes.edges.some((e) => e.id === t.exit && e.from === n.id));
      if (!n.schedule.length) delete n.schedule;
    }
    if (n.kind !== "splitter") continue;
    const outs = d.routes.edges.filter((e) => e.from === n.id);
    // A canary is between an old and a new version: with a branch gone or added it is a plain split.
    if (n.canary && (outs.length !== 2 || !outs.some((e) => e.id === n.canary))) delete n.canary;
    const sum = outs.reduce((a, e) => a + (e.weight ?? 0), 0);
    if (!outs.length || sum === 100) continue;
    if (sum === 0) {
      evenWeights(outs);
      continue;
    }
    let left = 100;
    outs.forEach((e, i) => {
      const w = i === outs.length - 1 ? left : Math.round(((e.weight ?? 0) / sum) * 100);
      e.weight = w;
      left -= w;
    });
  }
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
