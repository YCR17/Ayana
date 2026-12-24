"use client";

import { useEffect, useState } from "react";
import { Check, CircleSlash, Loader2, Play, Send, X } from "lucide-react";
import type { ApiDomain, ApiNode, ApiService } from "@/lib/api-types";
import { api, apiEnabled, type ApiError } from "@/lib/api";
import { cn } from "@/lib/format";
import { ANY_HOST, siteName } from "@/lib/site-address";
import { BAN_PATHS, frontOf, httpsOn, oneWay, passWay, pathHits, rewritePath, ruleName, stepLabel, twoWay, type Trail } from "./model";

/*
  Send a test request from the map, like a test packet in a network simulator: a real request
  through the edge (checks, route, service, error cleaner), or a dry run that only follows the
  route on paper. Either way: every step in order, and the path played on the map.
*/

type TraceResult = {
  status: number;
  ms: number;
  ray_id: string;
  body: string;
  truncated: boolean;
  edges: string[];
  blocked: string;
  upstream: string;
  cache: string;
  sanitized: boolean;
  /** replacements a body rewrite step made in the answer */
  rewrites?: number;
};

type Step = { word: string; detail?: string; state: "pass" | "stop" | "skip" | "info" | "end" };

/** What a route step is called on the map. */
export function stepName(site: ApiDomain, id: string, services: ApiService[]): string {
  const n = site.routes.nodes.find((x) => x.id === id);
  if (!n) return id;
  switch (n.kind) {
    case "router":
      return siteName(site.host);
    case "upstream":
      return services.find((s) => s.id === n.service_id)?.name ?? (n.address ?? "").replace(/^https?:\/\//, "");
    case "tunnel":
      return `Tunnel ${n.tunnel_id}`;
  }
  return stepLabel(n);
}

type Req = { method: string; path: string; headers: Record<string, string> };

/** Whether a request takes a match on paper; null when only the edge can tell (address, country). */
function matchOnPaper(n: ApiNode, req: Req): { hit: boolean | null; why: string } {
  const list = (s?: string) =>
    (s ?? "")
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean);
  const [path, query = ""] = req.path.split("?");
  switch (n.match_on) {
    case "path": {
      const hit = list(n.value).some((p) => p === "/" || (p.endsWith("*") ? path.startsWith(p.slice(0, -1)) : path === p.replace(/\/$/, "") || path.startsWith(p.replace(/\/$/, "") + "/")));
      return { hit, why: hit ? `${path} matches` : `${path} does not` };
    }
    case "method": {
      const hit = list(n.value).some((m) => m.toUpperCase() === req.method);
      return { hit, why: hit ? `${req.method} matches` : `${req.method} is not one of them` };
    }
    case "query": {
      const q = new URLSearchParams(query);
      const hit = q.has(n.header ?? "") && (!n.value || q.getAll(n.header ?? "").includes(n.value));
      return { hit, why: hit ? "the query matches" : `no ?${n.header}${n.value ? `=${n.value}` : ""}` };
    }
    case "schedule": {
      const parts = new Intl.DateTimeFormat("en-US", { timeZone: n.tz || "UTC", weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date());
      const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
      const day = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(get("weekday"));
      const m = Number(get("hour")) * 60 + Number(get("minute"));
      const clock = (s?: string) => Number((s ?? "0:0").split(":")[0]) * 60 + Number((s ?? "0:0").split(":")[1]);
      const [a, b] = [clock(n.time_from), clock(n.time_to)];
      const inTime = a < b ? m >= a && m < b : m >= a || m < b;
      const hit = (!n.days?.length || n.days.includes(day)) && inTime;
      return { hit, why: hit ? "inside the window now" : "outside the window now" };
    }
    case "ip":
    case "country":
      return { hit: null, why: "the edge decides from the visitor; a real send shows it" };
    case "origin":
      return { hit: null, why: "the edge decides from how the request arrives (tunnel, LAN, this machine); a real send shows it" };
    default: {
      const got = headerOf(req.headers, n.header ?? "") ?? cookieOf(req.headers, n.header ?? "");
      return { hit: got !== undefined && got === n.value, why: got === undefined ? "not sent: skipped" : got === n.value ? "matches" : `sent "${got}": no match` };
    }
  }
}

function parseHeaders(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const i = line.indexOf(":");
    if (i > 0) out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}

const headerOf = (h: Record<string, string>, name: string) => Object.entries(h).find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1];
const cookieOf = (h: Record<string, string>, name: string) =>
  (headerOf(h, "Cookie") ?? "")
    .split(";")
    .map((c) => c.trim().split("="))
    .find(([k]) => k === name)?.[1];

/**
 * Follows the route on paper: which header matches fire, where copies go, how a split divides,
 * where it ends. Nothing is sent; checks that need the request itself are left to a real send.
 */
export function dryRun(site: ApiDomain, req: Req, services: ApiService[]): { edges: string[]; steps: Step[] } {
  let path = req.path.split("?")[0] || "/";
  const edges: string[] = [];
  const steps: Step[] = [];
  const nodes = new Map(site.routes.nodes.map((n) => [n.id, n]));
  const outs = (id: string) => site.routes.edges.filter((e) => e.from === id);
  const router = site.routes.nodes.find((n) => n.kind === "router");
  // Where the routes give a request no way on: a site shows its page, "Other sites" refuses the host.
  const nothing = site.host === ANY_HOST ? "The host is refused: 421" : `Visitors see the ${site.placeholder.kind === "404" ? "404" : site.placeholder.kind} page`;
  if (!router) return { edges, steps: [{ word: "No route yet", detail: nothing, state: "end" }] };

  /**
   * A one-way step, on the routes or inside a condition: what it does to this request. false
   * when the request stops there.
   */
  const oneStep = (n: ApiNode): boolean => {
    if (n.state === "block") {
      steps.push({ word: stepLabel(n), detail: "switched off, stopping traffic: 503", state: "stop" });
      return false;
    }
    if (n.state === "pass") {
      steps.push({ word: stepLabel(n), detail: "switched off: passed by", state: "skip" });
      return true;
    }
    switch (n.kind) {
      case "chaos":
        steps.push({ word: "Fault", detail: `+${n.latency_ms ?? 0} ms, ${n.error_rate_pct ?? 0}% fail with ${n.error_status ?? 503}`, state: "info" });
        return true;
      case "rewrite": {
        const p = rewritePath(path, n.strip_prefix, n.add_prefix);
        steps.push({ word: "Rewrite path", detail: `${path} → ${p}`, state: "info" });
        path = p;
        return true;
      }
      case "headers":
        steps.push({ word: stepLabel(n), detail: "headers set and removed on the way", state: "info" });
        return true;
      case "body_rewrite":
        steps.push({ word: stepLabel(n), detail: "the answer is rewritten on its way back, if it is text; a real send counts the replacements", state: "info" });
        return true;
      case "retry":
        steps.push({ word: stepLabel(n), detail: `${n.timeout_ms ? `${n.timeout_ms} ms per try` : "no time limit"}`, state: "info" });
        return true;
      case "limit":
        steps.push({ word: stepLabel(n), detail: `over it: ${n.limit_status ?? 429}`, state: "info" });
        return true;
      case "login": {
        const sent = n.auth?.kind === "api_key" ? headerOf(req.headers, n.auth.api_header || "X-API-Key") : headerOf(req.headers, n.auth?.kind === "jwt" ? n.auth.jwt?.header || "Authorization" : "Authorization");
        const open = n.auth?.skip_paths.some((p) => p === path || (p.endsWith("*") && path.startsWith(p.slice(0, -1))));
        steps.push({ word: stepLabel(n), detail: open ? `${path} is open to anyone` : sent ? "a login was sent; the edge checks it" : "no login sent: 401", state: open || sent ? "pass" : "stop" });
        return !!(open || sent);
      }
      case "cache":
        steps.push({ word: stepLabel(n), detail: req.method === "GET" ? "kept after the first answer" : `${req.method} is never cached`, state: "info" });
        return true;
      case "firewall":
        steps.push({ word: stepLabel(n), detail: n.waf?.mode === "detection" ? "looks for attacks and writes them down" : "an attack is stopped here: 403", state: "info" });
        return true;
      case "geo":
        steps.push({ word: stepLabel(n), detail: "the edge decides from the visitor's country; a real send shows it", state: "info" });
        return true;
      case "clean":
        steps.push({ word: stepLabel(n), detail: `${site.response_sanitizer.length} cleaning rules on the answer`, state: "info" });
        return true;
      case "maintenance":
        steps.push({ word: "Maintenance", detail: n.allow_ips?.length && outs(n.id).length ? `503 page, except for ${n.allow_ips.join(", ")}` : "503 page", state: "end" });
        return false;
      case "waitroom":
        steps.push({ word: stepLabel(n), detail: "in, unless it is full", state: "info" });
        return true;
      case "cors":
        steps.push({ word: stepLabel(n), detail: "a browser call from a listed origin gets the CORS headers; its preflight is answered here", state: "info" });
        return true;
      case "body_limit":
        steps.push({ word: stepLabel(n), detail: "a bigger request body is turned away: 413", state: "info" });
        return true;
      case "queue":
        steps.push({ word: stepLabel(n), detail: "waits for a place when it is full; 503 if none comes", state: "info" });
        return true;
      case "tap":
        steps.push({ word: stepLabel(n), detail: "recorded when you have asked it to; nothing changes", state: "info" });
        return true;
      case "alert":
        steps.push({ word: stepLabel(n), detail: "speaks up when answers go wrong; nothing changes", state: "info" });
        return true;
      case "bot_check":
        steps.push({ word: stepLabel(n), detail: "scripts are asked to pass a browser check first", state: "info" });
        return true;
      case "images":
        steps.push({ word: stepLabel(n), detail: "pictures in the answer are made smaller", state: "info" });
        return true;
      case "forward_auth":
        steps.push({ word: stepLabel(n), detail: "your sign-in server is asked first; only its yes passes", state: "info" });
        return true;
      case "client_cert":
        steps.push({ word: stepLabel(n), detail: "only callers with a certificate from your CA pass; others get 403", state: "info" });
        return true;
      case "signed":
        steps.push({ word: stepLabel(n), detail: "only a signed link that has not run out passes; others get 403", state: "info" });
        return true;
      case "webhook":
        steps.push({ word: stepLabel(n), detail: "only a call the sender signed passes; others get 403", state: "info" });
        return true;
      case "allow":
        steps.push({ word: stepLabel(n), detail: "only listed addresses pass; others get 403", state: "info" });
        return true;
      case "query":
        steps.push({ word: stepLabel(n), detail: "query parameters set and removed", state: "info" });
        return true;
      case "compress":
        steps.push({ word: stepLabel(n), detail: "text answers are gzipped for browsers that accept it", state: "info" });
        return true;
    }
    return true;
  };

  const follow = (id: string, depth = 0) => {
    const n: ApiNode | undefined = nodes.get(id);
    if (!n || depth > 30) return;
    const next = outs(id);
    if (n.kind === "router") return atRouter(n);
    if (oneWay(n.kind)) {
      if (!oneStep(n)) return;
      if (!next[0]) return void steps.push({ word: "Nowhere to go on", detail: "the request stops here: 502", state: "stop" });
      edges.push(next[0].id);
      return follow(next[0].to, depth + 1);
    }
    if (n.state === "block") return void steps.push({ word: stepName(site, id, services), detail: "switched off, stopping traffic: 503", state: "stop" });
    if (n.state === "pass") {
      // Passed by, as the edge does (steps.go, passBy).
      const way = passWay(site, n);
      steps.push({ word: stepLabel(n), detail: "switched off: passed by", state: "skip" });
      if (!way) return void steps.push({ word: "Nowhere to go on", detail: "the request stops here: 502", state: "stop" });
      edges.push(way.id);
      return follow(way.to, depth + 1);
    }
    switch (n.kind) {
      case "condition": {
        // The first rule whose checks all match, its steps, then its cable (steps.go, condition).
        for (const r of n.rules ?? []) {
          if (r.state) {
            steps.push({ word: ruleName(n, r), detail: "switched off: skipped", state: "skip" });
            continue;
          }
          const checks = r.match.filter((m) => !m.state).map((m) => matchOnPaper(m, { ...req, path }));
          const miss = checks.find((c) => c.hit === false);
          if (miss) {
            steps.push({ word: ruleName(n, r), detail: miss.why, state: "skip" });
            continue;
          }
          const unsure = checks.some((c) => c.hit === null);
          steps.push({ word: ruleName(n, r), detail: `${checks.length ? (unsure ? "only the edge can tell; shown as matching" : "every check matches") : "takes every request"}: this request takes it`, state: "pass" });
          for (const s of r.steps) if (!oneStep(s)) return;
          const out = next.find((e) => e.branch === r.id);
          if (!out) return void steps.push({ word: "Nowhere to go on", detail: "this rule has no cable yet: 502", state: "stop" });
          edges.push(out.id);
          return follow(out.to, depth + 1);
        }
        const rest = next.find((e) => e.branch === "else");
        steps.push({ word: "Otherwise", detail: "no rule takes it", state: "info" });
        if (!rest) return void steps.push({ word: "Nowhere to go on", detail: "no else cable yet: 502", state: "stop" });
        edges.push(rest.id);
        return follow(rest.to, depth + 1);
      }
      case "switch": {
        const to = next.find((e) => e.id === n.active);
        if (!to) return void steps.push({ word: "Switch", detail: "no exit picked: 502", state: "stop" });
        steps.push({ word: "Switch", detail: `set to ${to.name || stepName(site, to.to, services)}`, state: "info" });
        edges.push(to.id);
        return follow(to.to, depth + 1);
      }
      case "splitter": {
        const total = next.reduce((a, e) => a + (e.weight ?? 0), 0) || 1;
        steps.push({ word: "Split", detail: next.map((e) => `${Math.round(((e.weight ?? 0) / total) * 100)}% → ${stepName(site, e.to, services)}`).join(" · "), state: "info" });
        for (const e of next) {
          edges.push(e.id);
          follow(e.to, depth + 1);
        }
        return;
      }
      case "match": {
        if (!twoWay(site, n)) break;
        // Further along a route: decided here, like the edge does (steps.go, matchStep).
        const yes = next.find((e) => !e.branch);
        const no = next.find((e) => e.branch === "else");
        const m = yes && no ? matchOnPaper(n, { ...req, path }) : null;
        const take = !yes ? no : !no ? yes : m?.hit === false ? no : yes;
        steps.push({ word: stepLabel(n), detail: !yes || !no ? "only one cable: every request takes it" : m?.hit === null ? `${m.why}; shown as matching` : (m?.why ?? ""), state: take === yes && yes && no ? "pass" : "info" });
        if (take) {
          edges.push(take.id);
          follow(take.to, depth + 1);
        }
        return;
      }
      case "mirror": {
        if (!twoWay(site, n)) break;
        const copy = next.find((e) => e.branch === "copy");
        const on = next.find((e) => !e.branch);
        steps.push({ word: stepLabel(n), detail: copy ? `a copy goes to ${stepName(site, copy.to, services)}; its answer is thrown away` : "no copy cable yet", state: "info" });
        if (copy) edges.push(copy.id);
        if (on) {
          edges.push(on.id);
          follow(on.to, depth + 1);
        } else steps.push({ word: "Nowhere to go on", detail: "the request stops here: 502", state: "stop" });
        return;
      }
      case "ban": {
        const caught = next.find((e) => e.branch === "caught");
        const on = next.find((e) => !e.branch);
        if (pathHits(path, n.ban_paths?.length ? n.ban_paths : BAN_PATHS)) {
          steps.push({ word: stepLabel(n), detail: caught ? `${path} is a decoy: the visitor is banned and goes to ${stepName(site, caught.to, services)}` : `${path} is a decoy: the visitor is banned and gets a 404`, state: "stop" });
          if (caught) {
            edges.push(caught.id);
            follow(caught.to, depth + 1);
          }
          return;
        }
        steps.push({ word: stepLabel(n), detail: "not a decoy path: goes on (a banned visitor would be caught here)", state: "info" });
        if (on) {
          edges.push(on.id);
          follow(on.to, depth + 1);
        } else steps.push({ word: "Nowhere to go on", detail: "the request stops here: 502", state: "stop" });
        return;
      }
      case "failover":
        steps.push({ word: "Failover", detail: next.length ? `main: ${stepName(site, next[0].to, services)}${next.length > 1 ? `, then ${next.slice(1).map((e) => stepName(site, e.to, services)).join(", ")}` : ""}` : "no cables yet", state: "info" });
        if (next[0]) {
          edges.push(next[0].id);
          follow(next[0].to, depth + 1);
        }
        return;
      case "balance":
        steps.push({ word: stepLabel(n), detail: `one of ${next.map((e) => stepName(site, e.to, services)).join(", ") || "nothing yet"}`, state: "info" });
        if (next[0]) {
          edges.push(next[0].id);
          follow(next[0].to, depth + 1);
        }
        return;
      case "upstream":
      case "tunnel":
      case "mock":
      case "static":
      case "redirect":
        steps.push({ word: stepName(site, id, services), detail: n.kind === "upstream" ? "the service answers" : n.kind === "tunnel" ? "the app behind the tunnel answers" : "Ayana answers", state: "end" });
        return;
    }
    for (const e of next) {
      edges.push(e.id);
      follow(e.to, depth + 1);
    }
  };

  /** The router: matches tried in order, copies sent, then the everyday route. */
  function atRouter(r: ApiNode) {
    let matched = false;
    for (const e of outs(r.id)) {
      const n = nodes.get(e.to);
      if (n?.kind !== "match" || matched) continue;
      if (n.state === "pass") {
        steps.push({ word: stepLabel(n), detail: "switched off: matches nothing", state: "skip" });
        continue;
      }
      const m = matchOnPaper(n, { ...req, path });
      if (m.hit) {
        matched = true;
        edges.push(e.id);
        if (n.state === "block") {
          steps.push({ word: stepLabel(n), detail: "matches, but it is switched off and stops traffic: 503", state: "stop" });
          continue;
        }
        steps.push({ word: stepLabel(n), detail: `${m.why}: this request takes the branch`, state: "pass" });
        const to = outs(n.id)[0];
        if (to) {
          edges.push(to.id);
          follow(to.to, 1);
        }
      } else steps.push({ word: stepLabel(n), detail: m.why, state: m.hit === null ? "info" : "skip" });
    }
    for (const e of outs(r.id)) {
      const n = nodes.get(e.to);
      if (n?.kind !== "mirror" || n.state) continue;
      const to = outs(n.id)[0];
      steps.push({ word: `Shadow copy ${n.sample_rate_pct ?? 0}%`, detail: to ? `a copy goes to ${stepName(site, to.to, services)}; its answer is thrown away` : "copies to nothing yet", state: "info" });
      edges.push(e.id);
      if (to) edges.push(to.id);
    }
    if (!matched) {
      const main = outs(r.id).find((e) => !["match", "mirror"].includes(nodes.get(e.to)?.kind ?? ""));
      if (main) {
        edges.push(main.id);
        follow(main.to, 1);
      } else steps.push({ word: "No everyday route", detail: nothing, state: "end" });
    }
  }

  // Every request passes the steps in front of the router first.
  const front = frontOf(site);
  // The site's cable into its first step in front was removed: nothing goes in.
  if ((front.length || site.routes.entry) && site.routes.unplugged) steps.push({ word: "Not connected", detail: `no cable from ${siteName(site.host)}: ${site.host === ANY_HOST ? 421 : 502}`, state: "stop" });
  else follow(site.routes.entry ?? front[0] ?? router.id);
  return { edges, steps };
}

/** Steps of a real request, from what the edge says happened to it. */
function realSteps(site: ApiDomain, r: TraceResult, services: ApiService[]): Step[] {
  const steps: Step[] = [{ word: "HTTPS", detail: httpsOn(site) ? "the edge does HTTPS" : "plain HTTP here", state: httpsOn(site) ? "pass" : "skip" }];
  if (r.blocked === "loop") steps.push({ word: "Loop", detail: "it came back to this edge: 508", state: "stop" });
  if (r.blocked !== "loop") {
    // The first step in front of the router has no cable into it: it is where requests start.
    const head = site.routes.unplugged ? undefined : (site.routes.entry ?? frontOf(site)[0]);
    if (head) steps.push({ word: stepName(site, head, services), detail: "every request starts here", state: "pass" });
    for (const id of r.edges) {
      const e = site.routes.edges.find((x) => x.id === id);
      if (e && site.routes.nodes.find((n) => n.id === e.to)?.kind !== "router") steps.push({ word: stepName(site, e.to, services), detail: `from ${stepName(site, e.from, services)}`, state: "pass" });
    }
    if (r.cache === "HIT" || r.cache === "COALESCED") steps.push({ word: "Cache", detail: "answered from the cache", state: "end" });
    const why = { rate_limit: " · a rate limit", auth: " · a login", waf: " · the firewall", geo_ip: " · a countries step", off: " · a step switched off" }[r.blocked] ?? "";
    steps.push({ word: r.upstream || "Answer", detail: `${r.status} in ${r.ms} ms${why}`, state: r.status >= 500 || why ? "stop" : "end" });
    if (r.rewrites) steps.push({ word: "Rewrite body", detail: `${r.rewrites} ${r.rewrites === 1 ? "replacement" : "replacements"} in the answer`, state: "info" });
    if (r.sanitized) steps.push({ word: "Clean errors", detail: "cleaned the answer before it left", state: "info" });
  }
  return steps;
}

const stepIcon: Record<Step["state"], { icon: typeof Check; tone: string }> = {
  pass: { icon: Check, tone: "bg-ink text-white" },
  stop: { icon: X, tone: "bg-err text-white" },
  skip: { icon: CircleSlash, tone: "bg-surface-2 text-faint" },
  info: { icon: Check, tone: "bg-surface text-ink-2" },
  end: { icon: Check, tone: "bg-accent text-white" },
};

type Through = { ray_id: string; time: string; method: string; path: string; status: number; latency_ms: number; edges?: string[] };

/** The last requests that went along one cable; picking one plays its whole path. */
export function ThroughCable({ siteId, edgeId, onTrail }: { siteId: string; edgeId: string; onTrail: (t: Trail, title: string) => void }) {
  // Keyed by site and cable where it is used, so a new cable starts empty.
  const [list, setList] = useState<Through[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    if (!apiEnabled) return;
    let stop = false;
    api
      .get<Through[]>(`/v1/domains/${encodeURIComponent(siteId)}/edges/${encodeURIComponent(edgeId)}/requests?limit=8`)
      .then((r) => !stop && setList(r ?? []))
      .catch((e: ApiError) => !stop && setErr(e.message));
    return () => {
      stop = true;
    };
  }, [siteId, edgeId]);
  if (!apiEnabled) return null;
  return (
    <div className="flex flex-col gap-2 border-t border-line pt-4">
      <p className="label">Recent requests along this cable</p>
      {err ? (
        <p className="text-[12.5px] text-err">{err}</p>
      ) : !list ? (
        <p className="text-[12.5px] text-muted">Loading…</p>
      ) : !list.length ? (
        <p className="text-[12.5px] text-muted">None in the recent log.</p>
      ) : (
        <ul className="-mx-2 flex flex-col">
          {list.map((r) => (
            <li key={r.ray_id}>
              <button
                type="button"
                className="flex w-full items-center gap-3 rounded-lg px-2 py-1.5 text-left text-[12.5px] transition-colors hover:bg-surface"
                title="Play its path on the map"
                onClick={() => onTrail({ site: siteId, edges: r.edges ?? [edgeId], upto: 0 }, `${r.method} ${r.path} · ${r.status}`)}
              >
                <span className={cn("num w-9 font-medium", r.status >= 500 ? "text-err" : r.status >= 400 ? "text-warn" : "text-ok")}>{r.status}</span>
                <span className="min-w-0 flex-1 truncate font-mono text-[12px]">
                  {r.method} {r.path}
                </span>
                <span className="num text-muted">{Math.round(r.latency_ms)} ms</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function TestPanel({ site, services, onTrail }: { site: ApiDomain; services: ApiService[]; onTrail: (t: Trail, title: string) => void }) {
  const [method, setMethod] = useState("GET");
  const [path, setPath] = useState("/");
  const [headers, setHeaders] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [out, setOut] = useState<{ kind: "real"; r: TraceResult; steps: Step[] } | { kind: "dry"; steps: Step[]; edges: string[] } | null>(null);

  const play = (edges: string[], title: string) => onTrail({ site: site.id, edges, upto: 0 }, title);

  const send = async () => {
    setBusy(true);
    setErr(null);
    try {
      const r = await api.post<TraceResult>(`/v1/domains/${site.id}/trace`, { method, path, headers: parseHeaders(headers) });
      setOut({ kind: "real", r, steps: realSteps(site, r, services) });
      play(r.edges, `${method} ${path} · ${r.status}`);
    } catch (e) {
      setErr((e as ApiError).message);
    } finally {
      setBusy(false);
    }
  };
  const dry = () => {
    const d = dryRun(site, { method, path: path.startsWith("/") ? path : `/${path}`, headers: parseHeaders(headers) }, services);
    setOut({ kind: "dry", ...d });
    setErr(null);
    play(d.edges, `Dry run · ${method} ${path}`);
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="pr-8">
        <p className="label">Test request</p>
        <h2 className="display mt-1 text-[20px] break-all">{siteName(site.host)}</h2>
      </div>
      <div className="grid grid-cols-[90px_1fr] gap-2">
        <select aria-label="Method" className="input" value={method} onChange={(e) => setMethod(e.target.value)}>
          {["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"].map((m) => (
            <option key={m}>{m}</option>
          ))}
        </select>
        <input aria-label="Path" className="input font-mono text-[12.5px]" value={path} onChange={(e) => setPath(e.target.value)} placeholder="/api/products" spellCheck={false} />
      </div>
      <div className="field">
        <label htmlFor="test-headers">Headers (one per line, optional)</label>
        <textarea
          id="test-headers"
          rows={3}
          className="input h-auto resize-none py-2 font-mono text-[12px]"
          value={headers}
          onChange={(e) => setHeaders(e.target.value)}
          placeholder={"X-Dev-Route: budi\nCookie: plan=beta"}
          spellCheck={false}
        />
      </div>
      <div className="flex flex-wrap gap-2">
        <button type="button" className="btn btn--primary btn--sm" disabled={busy || !apiEnabled} onClick={() => void send()} title={apiEnabled ? "A real request through the edge" : "Needs the engine"}>
          {busy ? <Loader2 size={14} className="animate-spin" /> : <Send size={14} />} Send
        </button>
        <button type="button" className="btn btn--secondary btn--sm" onClick={dry} title="Follow the route without sending anything">
          <Play size={14} /> Dry run
        </button>
      </div>
      <p className="text-[12.5px] text-muted">Send goes through the edge for real and reaches the service (marked Ayana-Test). Dry run only follows the route; nothing is sent.</p>
      {err && <p className="text-[13px] text-err">{err}</p>}

      {out && (
        <div className="flex flex-col gap-3 border-t border-line pt-4">
          {out.kind === "real" && (
            <p className="flex items-baseline gap-2">
              <span className={cn("figure text-[22px]", out.r.status >= 500 ? "text-err" : out.r.status >= 400 ? "text-warn" : "text-ok")}>{out.r.status}</span>
              <span className="text-[13px] text-muted">
                {out.r.ms} ms · ray <span className="font-mono text-[12px]">{out.r.ray_id}</span>
              </span>
            </p>
          )}
          <ol className="flex flex-col">
            {out.steps.map((s, i) => {
              const m = stepIcon[s.state];
              return (
                <li key={i} className="relative flex gap-3 pb-3 last:pb-0">
                  {i < out.steps.length - 1 && <span aria-hidden className="absolute top-6 bottom-0 left-[11px] w-px bg-line-strong" />}
                  <span className={cn("relative grid size-6 shrink-0 place-items-center rounded-full", m.tone)}>
                    <m.icon size={12} strokeWidth={2.2} />
                  </span>
                  <span className="min-w-0 pt-0.5 text-[13px]">
                    <span className={cn("block font-medium", s.state === "skip" && "text-faint", s.state === "stop" && "text-err")}>{s.word}</span>
                    {s.detail && <span className="block text-[12.5px] break-words text-muted">{s.detail}</span>}
                  </span>
                </li>
              );
            })}
          </ol>
          <button type="button" className="btn btn--quiet btn--sm self-start" onClick={() => play(out.kind === "real" ? out.r.edges : out.edges, out.kind === "real" ? `${method} ${path} · ${out.r.status}` : `Dry run · ${method} ${path}`)}>
            <Play size={14} /> Play again on the map
          </button>
          {out.kind === "real" && out.r.body && (
            <details className="text-[12.5px]">
              <summary className="cursor-pointer text-muted">Answer body{out.r.truncated ? " (first 4 KB)" : ""}</summary>
              <pre className="code mt-2 max-h-[200px] overflow-auto">{out.r.body}</pre>
            </details>
          )}
        </div>
      )}
    </div>
  );
}
