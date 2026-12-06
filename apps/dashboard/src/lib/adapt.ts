// Converts between the control plane's shapes and the ones the dashboard components use.

import type { ApiCertStatus, ApiDomain, ApiPipeline, ApiRecord, ApiService } from "./api-types";
import { cacheDefaults, type Domain, type PipelineConfig, type RequestRecord, type Service, type Upstream } from "./types";

const hostOf = (url: string) => url.replace(/^https?:\/\//, "").split("/")[0];

export function toUiService(s: ApiService): Service {
  return {
    id: s.id,
    name: s.name,
    url: s.url,
    health_path: s.health_path,
    interval_s: s.interval_s,
    timeout_s: s.timeout_s,
    skip_tls_verify: s.skip_tls_verify,
    host_header: s.host_header,
    tags: s.tags ?? [],
    notes: s.notes,
    health: s.breaker_open ? "degraded" : s.health === "healthy" ? "healthy" : s.health === "down" ? "down" : "unknown",
    p95_ms: Math.round(s.p95_ms ?? 0),
    rps: Math.round((s.rps ?? 0) * 100) / 100,
    series: s.series?.length ? s.series : [0, 0],
  };
}

export function fromUiPipeline(p: ApiPipeline, rules: number): PipelineConfig {
  return {
    ...p,
    tls: { ...p.tls, enabled: true },
    // An edge older than the cache check sends none: start from the defaults.
    cache: { ...cacheDefaults, ...p.cache, paths: p.cache?.paths ?? [] },
    sanitizer: { ...p.sanitizer, rules },
    auth: {
      ...p.auth,
      users: p.auth.users.map((u) => ({ name: u.name, hash: "" })),
      api_keys: p.auth.api_keys.map((k) => ({ ...k })),
      skip_paths: p.auth.skip_paths ?? [],
    },
  };
}

/** Secrets never travel to the edge from here; the edge keeps the stored hashes. */
export function toApiPipeline(p: PipelineConfig): ApiPipeline {
  const { rules, ...masking } = p.sanitizer;
  void rules;
  return {
    ...p,
    sanitizer: masking,
    auth: {
      ...p.auth,
      users: p.auth.users.map((u) => ({ name: u.name })),
      api_keys: p.auth.api_keys.map(({ id, label, prefix, created, last_used }) => ({ id, label, prefix, created, last_used })),
    },
  };
}

/** The dashboard's domain shape, with the API document kept in `raw` for editing. */
/** The certificate as the dashboard shows it: state and days left. */
function tlsOf(c?: ApiCertStatus): Pick<Domain, "tls" | "tls_expires_in_days"> {
  const days = c?.not_after ? Math.ceil((new Date(c.not_after).getTime() - Date.now()) / 86_400_000) : 0;
  switch (c?.status) {
    case "active":
      return { tls: "active", tls_expires_in_days: days };
    case "expired":
    case "error":
      return { tls: "error", tls_expires_in_days: days };
    case "none":
    case "off":
      return { tls: "none", tls_expires_in_days: 0 };
    default:
      return { tls: "pending", tls_expires_in_days: 0 };
  }
}

export function toUiDomain(d: ApiDomain, services: ApiService[], cert?: ApiCertStatus): Domain {
  const svc = new Map(services.map((s) => [s.id, s]));
  const nodes = new Map(d.routes.nodes.map((n) => [n.id, n]));
  const out = (id: string) => d.routes.edges.filter((e) => e.from === id);
  const label = (id: string) => {
    const n = nodes.get(id);
    if (!n) return id;
    if (n.service_id) return svc.get(n.service_id)?.name ?? n.service_id;
    if (n.address) return hostOf(n.address);
    if (n.kind === "tunnel") return `tunnel ${n.tunnel_id ?? ""}`.trim();
    if (n.kind === "mock") return `fixed ${n.mock_status ?? 200}`;
    if (n.kind === "redirect") return `redirect ${n.redirect_code ?? 301}`;
    return n.kind;
  };
  const target = (id: string) => {
    const n = nodes.get(id);
    if (n?.kind === "tunnel") return `local tunnel · ${n.tunnel_id ?? ""}`;
    if (n?.kind === "redirect") return n.redirect_url ?? "";
    return n?.service_id ? (svc.get(n.service_id)?.url ?? "") : (n?.address ?? "");
  };

  const upstreams: Upstream[] = [];
  const mirrors: Domain["shadow_mirrors"] = [];
  const overrides: Domain["dev_overrides"] = [];
  for (const e of out("router")) {
    const n = nodes.get(e.to);
    if (!n) continue;
    if (n.kind === "splitter") {
      for (const s of out(n.id)) upstreams.push({ id: label(s.to), target: target(s.to), weight: s.weight ?? 0 });
    } else if (n.kind === "upstream" || n.kind === "tunnel" || n.kind === "mock" || n.kind === "redirect") {
      // Everyday traffic ends here: a service, an address, a local tunnel or a fixed answer.
      upstreams.push({ id: label(n.id), target: target(n.id), weight: 100 });
    } else if (n.kind === "mirror") {
      const to = out(n.id)[0];
      if (to) mirrors.push({ target: target(to.to), sample_rate_pct: n.sample_rate_pct ?? 0 });
    } else if (n.kind === "match") {
      overrides.push({ header: n.header ?? "", value: n.value ?? "", tunnel_id: n.tunnel_id ?? "" });
    }
  }

  return {
    id: d.id,
    host: d.host,
    ...tlsOf(cert),
    pipeline: fromUiPipeline(d.pipeline, d.response_sanitizer.length),
    strategy: upstreams.length > 1 ? "weighted" : "active",
    upstreams,
    dev_overrides: overrides,
    shadow_mirrors: mirrors,
    response_sanitizer: d.response_sanitizer.map((r) => ({ ...r })),
    stats: {
      rps: Math.round((d.stats?.rps ?? 0) * 10) / 10,
      p95_ms: Math.round(d.stats?.p95_ms ?? 0),
      error_pct: Math.round((d.stats?.error_pct ?? 0) * 10) / 10,
      series: d.stats?.series?.length ? d.stats.series : [0, 0],
    },
    waf_blocked_24h: d.waf?.blocked ?? 0,
    version: d.version,
    raw: d,
  };
}

const clock = (iso: string) => new Date(iso).toTimeString().slice(0, 8);

export function toUiRecord(r: ApiRecord): RequestRecord {
  return {
    ray_id: r.ray_id,
    time: clock(r.time),
    method: (["GET", "POST", "PUT", "PATCH", "DELETE"].includes(r.method) ? r.method : "GET") as RequestRecord["method"],
    host: r.host,
    path: r.path,
    status: r.status,
    latency_ms: Math.round(r.latency_ms),
    upstream: r.blocked ? `Stopped by ${r.blocked.replace("_", " ")}` : r.upstream || "—",
    client_ip: r.client_ip,
    country: r.country ?? "",
    scheme: r.scheme,
    via_proxy: r.via_proxy,
    cf_ray: r.cf_ray,
    sanitized: r.sanitized,
    waf: r.blocked === "waf" ? { rule_id: "waf", action: "blocked" } : undefined,
    request_headers: r.request_headers ?? {},
    raw_response: r.raw_response,
    sanitized_response: r.sanitized_response,
  };
}
