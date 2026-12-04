import type {
  ActivityItem,
  Container,
  Domain,
  PipelineConfig,
  RequestRecord,
  Service,
  Snapshot,
  Tunnel,
  WafEvent,
} from "./types";

// Deterministic series so server and client render the same numbers.
export function series(seed: number, base: number, spread: number, n = 30): number[] {
  let s = seed;
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    s = (s * 9301 + 49297) % 233280;
    const r = s / 233280;
    const wave = Math.sin((i + seed) / 4) * spread * 0.5;
    out.push(Math.max(0, Math.round(base + wave + (r - 0.5) * spread)));
  }
  return out;
}

type PipelinePatch = { [K in keyof PipelineConfig]?: Partial<PipelineConfig[K]> };

/** Every domain starts from the same safe defaults; mocks override only what differs. */
export function makePipeline(p: PipelinePatch = {}): PipelineConfig {
  return {
    tls: { enabled: true, force_https: true, hsts: true, min_version: "1.2", http3: true, ...p.tls },
    rate_limit: { enabled: false, rps: 100, burst: 200, key: "ip", status: 429, ...p.rate_limit },
    geo_ip: { enabled: false, mode: "block", block_countries: [], block_asn: [], allow_ips: [], ...p.geo_ip },
    waf: { enabled: true, mode: "detection", ruleset: "owasp-crs-v4", paranoia: 1, anomaly_threshold: 5, exclusions: [], ...p.waf },
    auth: {
      enabled: false,
      realm: "Restricted",
      users: [],
      api_header: "X-API-Key",
      api_keys: [],
      jwt: { jwks_url: "", issuer: "", audience: "", header: "Authorization" },
      skip_paths: [],
      ...p.auth,
    },
    cache: { enabled: false, ttl_s: 60, max_body_kb: 512, paths: [], coalesce: true, ...p.cache },
    sanitizer: { enabled: false, rules: 0, mask_pii: true, mask_cards: true, mask_tokens: true, ...p.sanitizer },
  };
}

export const domains: Domain[] = [
  {
    id: "app",
    host: "app.domain.com",
    tls: "active",
    tls_expires_in_days: 71,
    pipeline: makePipeline({
      rate_limit: { enabled: true, rps: 100, burst: 200 },
      geo_ip: { enabled: true, block_countries: ["KP", "IR"], block_asn: ["AS14061"] },
      waf: { enabled: true, mode: "prevention", exclusions: [{ rule_id: "941100", path: "/api/comments" }] },
      auth: { enabled: false },
      sanitizer: { enabled: true, rules: 2 },
    }),
    strategy: "weighted",
    upstreams: [
      { id: "abc-1", target: "http://172.18.0.2:3000", weight: 20, drain_timeout_sec: 30 },
      {
        id: "abc-2",
        target: "http://172.18.0.3:3000",
        weight: 80,
        circuit_breaker: { error_threshold_pct: 50, cooldown_sec: 15 },
      },
    ],
    dev_overrides: [{ header: "X-Dev-Route", value: "budi", tunnel_id: "tun_budi_99" }],
    shadow_mirrors: [{ target: "http://172.18.0.4:3000", sample_rate_pct: 100 }],
    response_sanitizer: [
      {
        id: "san_1",
        match_status: [500, 502, 503],
        match_content_type: "application/json",
        action: "mutate_json",
        operations: [
          { op: "replace", path: "message", value: "Layanan sedang dalam pemeliharaan." },
          { op: "delete", path: "stack_trace" },
          { op: "inject", path: "ray_id", value: "{{request.ray_id}}" },
        ],
      },
      {
        id: "san_2",
        match_status: [404],
        match_content_type: "text/html",
        action: "rewrite",
      },
    ],
    stats: { rps: 284, p95_ms: 112, error_pct: 0.4, series: series(3, 280, 60) },
    waf_blocked_24h: 1_284,
  },
  {
    id: "api",
    host: "api.domain.com",
    tls: "active",
    tls_expires_in_days: 44,
    pipeline: makePipeline({
      rate_limit: { enabled: true, rps: 400, burst: 800, key: "api_key" },
      waf: { enabled: true, mode: "detection" },
      auth: {
        enabled: true,
        kind: "jwt",
        jwt: { jwks_url: "https://auth.domain.com/.well-known/jwks.json", issuer: "https://auth.domain.com/", audience: "api.domain.com", header: "Authorization" },
        skip_paths: ["/v2/health", "/v2/catalog"],
      },
      sanitizer: { enabled: true, rules: 1 },
    }),
    strategy: "active",
    upstreams: [{ id: "api-3", target: "http://172.18.0.8:8080", weight: 100 }],
    dev_overrides: [],
    shadow_mirrors: [],
    response_sanitizer: [
      {
        id: "san_3",
        match_status: [500],
        match_content_type: "application/json",
        action: "allowlist",
        allow_keys: ["status", "error_code", "ray_id"],
      },
    ],
    stats: { rps: 1_120, p95_ms: 64, error_pct: 3.8, series: series(11, 1100, 240) },
    waf_blocked_24h: 0,
  },
  {
    id: "staging",
    host: "staging.domain.com",
    tls: "active",
    tls_expires_in_days: 12,
    pipeline: makePipeline({
      rate_limit: { enabled: false, rps: 50, burst: 100 },
      waf: { enabled: true, mode: "detection" },
      auth: {
        enabled: true,
        kind: "basic",
        realm: "Staging",
        users: [
          { name: "qa", hash: "$2b$10$Q7…" },
          { name: "client-preview", hash: "$2b$10$h1…" },
        ],
      },
      sanitizer: { enabled: false, rules: 0 },
    }),
    strategy: "active",
    upstreams: [{ id: "stg-1", target: "http://172.18.0.12:3000", weight: 100 }],
    dev_overrides: [
      { header: "X-Dev-Route", value: "sari", tunnel_id: "tun_sari_12" },
      { header: "X-Dev-Route", value: "budi", tunnel_id: "tun_budi_99" },
    ],
    shadow_mirrors: [],
    response_sanitizer: [],
    stats: { rps: 18, p95_ms: 210, error_pct: 1.1, series: series(5, 18, 10) },
    waf_blocked_24h: 7,
  },
  {
    id: "pr-42",
    host: "pr-42.app.domain.com",
    tls: "pending",
    tls_expires_in_days: 90,
    pipeline: makePipeline({
      rate_limit: { enabled: true, rps: 20, burst: 40 },
      waf: { enabled: true, mode: "detection" },
      auth: { enabled: true, kind: "api_key", api_keys: [{ id: "k1", label: "Reviewer", prefix: "ayk_7Hq2", created: "Today", last_used: "12 min ago" }] },
      sanitizer: { enabled: false, rules: 0 },
    }),
    strategy: "active",
    upstreams: [{ id: "app-pr-42", target: "http://172.18.0.21:3000", weight: 100 }],
    dev_overrides: [],
    shadow_mirrors: [],
    response_sanitizer: [],
    stats: { rps: 2, p95_ms: 95, error_pct: 0, series: series(7, 2, 3) },
    waf_blocked_24h: 0,
  },
];

export const containers: Container[] = [
  { id: "c1", name: "abc-1", image: "registry.local/app:1.8.2", ip: "172.18.0.2", port: 3000, health: "draining", uptime: "6d 4h", labels: { "proxy.domain": "app.domain.com" }, attached_to: "app" },
  { id: "c2", name: "abc-2", image: "registry.local/app:1.9.0", ip: "172.18.0.3", port: 3000, health: "healthy", uptime: "2h 11m", labels: { "proxy.domain": "app.domain.com" }, attached_to: "app" },
  { id: "c3", name: "abc-shadow", image: "registry.local/app:2.0.0-rc1", ip: "172.18.0.4", port: 3000, health: "healthy", uptime: "48m", labels: { "proxy.role": "mirror" }, attached_to: "app" },
  { id: "c4", name: "api-3", image: "registry.local/api:4.2.1", ip: "172.18.0.8", port: 8080, health: "degraded", uptime: "12d 1h", labels: { "proxy.domain": "api.domain.com" }, attached_to: "api" },
  { id: "c5", name: "stg-1", image: "registry.local/app:2.0.0-rc2", ip: "172.18.0.12", port: 3000, health: "healthy", uptime: "1d 3h", labels: { "proxy.domain": "staging.domain.com" }, attached_to: "staging" },
  { id: "c6", name: "app-pr-42", image: "registry.local/app:pr-42", ip: "172.18.0.21", port: 3000, health: "healthy", uptime: "22m", labels: { "proxy.preview.pr": "42" }, attached_to: "pr-42" },
  { id: "c7", name: "abc-3", image: "registry.local/app:1.9.1", ip: "172.18.0.5", port: 3000, health: "healthy", uptime: "4m", labels: { "proxy.domain": "app.domain.com" } },
  { id: "c8", name: "worker-queue", image: "registry.local/worker:0.7.0", ip: "172.18.0.9", port: 9000, health: "down", uptime: "—", labels: {} },
];

const rawError = `{
  "message": "pq: duplicate key value violates unique constraint \\"orders_pkey\\"",
  "stack_trace": "at OrderRepo.insert (/srv/app/repo/order.ts:88)\\n  at CheckoutService.place (/srv/app/svc/checkout.ts:142)",
  "db_host": "10.0.4.12",
  "status": 500
}`;

const sanitizedError = `{
  "message": "Layanan sedang dalam pemeliharaan.",
  "db_host": "10.0.4.12",
  "status": 500,
  "ray_id": "8f2c1a07d4e9b3c6"
}`;

export const requests: RequestRecord[] = [
  {
    ray_id: "8f2c1a07d4e9b3c6", time: "14:22:08.412", method: "POST", host: "app.domain.com", path: "/api/checkout",
    status: 500, latency_ms: 342, upstream: "abc-2", client_ip: "103.47.132.18", country: "ID", sanitized: true,
    request_headers: { "content-type": "application/json", "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1)", authorization: "Bearer ••••••••" },
    request_body: `{"cart_id":"c_81723","payment":"va_bca"}`,
    raw_response: rawError, sanitized_response: sanitizedError,
  },
  { ray_id: "8f2c19ff02a1c7d0", time: "14:22:08.377", method: "GET", host: "app.domain.com", path: "/api/products?page=2", status: 200, latency_ms: 38, upstream: "abc-2", client_ip: "36.68.201.4", country: "ID", sanitized: false, request_headers: { accept: "application/json" }, raw_response: `{"items":[…],"page":2}` },
  { ray_id: "8f2c19fb9be0a412", time: "14:22:08.301", method: "GET", host: "app.domain.com", path: "/search?q=1' OR '1'='1", status: 403, latency_ms: 2, upstream: "—", client_ip: "185.220.101.7", country: "DE", sanitized: false, waf: { rule_id: "942100", action: "blocked" }, request_headers: { accept: "*/*", "user-agent": "sqlmap/1.8" } },
  { ray_id: "8f2c19f04c7e1b55", time: "14:22:08.244", method: "GET", host: "api.domain.com", path: "/v2/orders/18273", status: 200, latency_ms: 51, upstream: "api-3", client_ip: "10.12.0.4", country: "ID", sanitized: false, request_headers: { authorization: "Bearer ••••••••" }, raw_response: `{"id":18273,"state":"paid"}` },
  { ray_id: "8f2c19e8a3d07f19", time: "14:22:08.190", method: "GET", host: "staging.domain.com", path: "/dashboard", status: 200, latency_ms: 188, upstream: "tun_budi_99", client_ip: "112.215.66.30", country: "ID", sanitized: false, request_headers: { "x-dev-route": "budi" }, raw_response: "<!doctype html>…" },
  { ray_id: "8f2c19e1f9c2a6e8", time: "14:22:08.122", method: "PATCH", host: "api.domain.com", path: "/v2/users/me", status: 502, latency_ms: 30012, upstream: "api-3", client_ip: "114.124.8.90", country: "ID", sanitized: true, request_headers: { "content-type": "application/json" }, request_body: `{"name":"Rina"}`, raw_response: `{"error":"upstream timeout","pod":"api-3","trace":"ctx deadline exceeded"}`, sanitized_response: `{"status":502,"error_code":"UPSTREAM_UNAVAILABLE","ray_id":"8f2c19e1f9c2a6e8"}` },
  { ray_id: "8f2c19d76b2e9fa3", time: "14:22:08.054", method: "GET", host: "app.domain.com", path: "/assets/app.4f9a.js", status: 200, latency_ms: 4, upstream: "cache", client_ip: "182.253.14.77", country: "ID", sanitized: false, request_headers: { accept: "*/*" } },
  { ray_id: "8f2c19cd0e8f4b21", time: "14:22:07.981", method: "POST", host: "app.domain.com", path: "/api/comments", status: 200, latency_ms: 74, upstream: "abc-1", client_ip: "49.0.33.120", country: "SG", sanitized: false, waf: { rule_id: "941100", action: "logged" }, request_headers: { "content-type": "application/json" }, request_body: `{"body":"<b>great</b> article"}` },
  { ray_id: "8f2c19c4a51d7e66", time: "14:22:07.903", method: "DELETE", host: "api.domain.com", path: "/v2/sessions/current", status: 204, latency_ms: 22, upstream: "api-3", client_ip: "103.3.60.2", country: "ID", sanitized: false, request_headers: {} },
  { ray_id: "8f2c19bb3f6c0d92", time: "14:22:07.850", method: "GET", host: "pr-42.app.domain.com", path: "/", status: 200, latency_ms: 96, upstream: "app-pr-42", client_ip: "140.213.5.9", country: "ID", sanitized: false, request_headers: {} },
];

export const wafEvents: WafEvent[] = [
  { id: "w1", time: "14:22:08", host: "app.domain.com", method: "GET", path: "/search", rule_id: "942100", rule_msg: "SQL injection attack detected via libinjection", category: "SQLi", action: "blocked", client_ip: "185.220.101.7", country: "DE", payload: "q=1' OR '1'='1&sort=price", match: { start: 2, end: 14 } },
  { id: "w2", time: "14:21:57", host: "app.domain.com", method: "POST", path: "/api/comments", rule_id: "941100", rule_msg: "XSS attack detected via libinjection", category: "XSS", action: "logged", client_ip: "49.0.33.120", country: "SG", payload: `{"body":"<b>great</b> article"}`, match: { start: 9, end: 17 } },
  { id: "w3", time: "14:20:41", host: "app.domain.com", method: "GET", path: "/download", rule_id: "930100", rule_msg: "Path traversal attack (/../)", category: "LFI", action: "blocked", client_ip: "45.148.10.240", country: "NL", payload: "file=../../../../etc/passwd", match: { start: 5, end: 27 } },
  { id: "w4", time: "14:18:12", host: "staging.domain.com", method: "POST", path: "/api/run", rule_id: "932160", rule_msg: "Remote command execution: Unix shell code found", category: "RCE", action: "logged", client_ip: "112.215.66.30", country: "ID", payload: `cmd=;cat /etc/shadow`, match: { start: 4, end: 20 } },
  { id: "w5", time: "14:15:03", host: "app.domain.com", method: "GET", path: "/", rule_id: "920350", rule_msg: "Host header is a numeric IP address", category: "Protocol", action: "blocked", client_ip: "167.94.138.52", country: "US", payload: "Host: 203.0.113.10", match: { start: 6, end: 18 } },
  { id: "w6", time: "14:11:47", host: "app.domain.com", method: "POST", path: "/api/editor/save", rule_id: "941160", rule_msg: "NoScript XSS InjectionChecker: HTML injection", category: "XSS", action: "blocked", client_ip: "36.81.4.199", country: "ID", payload: `{"html":"<p onclick=\\"track()\\">Promo</p>"}`, match: { start: 12, end: 33 } },
];

export const snapshots: Snapshot[] = [
  {
    id: "s14", version: 14, time: "Today, 14:02", author: "rina", host: "app.domain.com",
    summary: "Shift weight abc-1 → abc-2 to 80 / 20", current: true, error_pct_after: 0.4,
    diff: [
      { kind: "context", line: `"upstreams": [` },
      { kind: "context", line: `  { "id": "abc-1",` },
      { kind: "remove", line: `    "weight": 50,` },
      { kind: "add", line: `    "weight": 20,` },
      { kind: "context", line: `    "drain_timeout_sec": 30 },` },
      { kind: "context", line: `  { "id": "abc-2",` },
      { kind: "remove", line: `    "weight": 50,` },
      { kind: "add", line: `    "weight": 80,` },
    ],
  },
  {
    id: "s13", version: 13, time: "Today, 13:40", author: "rina", host: "app.domain.com",
    summary: "Add shadow mirror to abc-shadow at 100%", current: false, error_pct_after: 0.5,
    diff: [
      { kind: "context", line: `"shadow_mirrors": [` },
      { kind: "add", line: `  { "target": "http://172.18.0.4:3000", "sample_rate_pct": 100 }` },
      { kind: "context", line: `]` },
    ],
  },
  {
    id: "s12", version: 12, time: "Today, 11:15", author: "budi", host: "app.domain.com",
    summary: "Canary abc-2 at 50%", current: false, error_pct_after: 6.2,
    diff: [
      { kind: "remove", line: `  { "id": "abc-1", "weight": 100 }` },
      { kind: "add", line: `  { "id": "abc-1", "weight": 50 },` },
      { kind: "add", line: `  { "id": "abc-2", "weight": 50 }` },
    ],
  },
  {
    id: "s11", version: 11, time: "Yesterday, 17:48", author: "rina", host: "app.domain.com",
    summary: "WAF to prevention mode", current: false, error_pct_after: 0.3,
    diff: [
      { kind: "remove", line: `"waf": { "enabled": true, "mode": "detection" }` },
      { kind: "add", line: `"waf": { "enabled": true, "mode": "prevention" }` },
    ],
  },
  {
    id: "s10", version: 10, time: "Yesterday, 09:02", author: "system", host: "app.domain.com",
    summary: "Sanitizer: hide stack_trace on 5xx", current: false, error_pct_after: 0.3,
    diff: [
      { kind: "add", line: `{ "op": "delete", "path": "stack_trace" }` },
    ],
  },
];

export const tunnels: Tunnel[] = [
  { id: "tun_budi_99", tag: "budi", host: "staging.domain.com", local_port: 3000, developer: "budi", connected_since: "1h 12m", rps: 3, client: "ayana-cli 0.4.1 · macOS" },
  { id: "tun_sari_12", tag: "sari", host: "staging.domain.com", local_port: 5173, developer: "sari", connected_since: "18m", rps: 1, client: "ayana-cli 0.4.1 · Windows" },
];

export const activity: ActivityItem[] = [
  { id: "a1", time: "14:02", kind: "deploy", text: "Weight shifted to abc-2 (80%)", host: "app.domain.com" },
  { id: "a2", time: "13:51", kind: "circuit", text: "Circuit half-open on api-3, probing", host: "api.domain.com" },
  { id: "a3", time: "13:40", kind: "deploy", text: "Shadow mirror added (abc-shadow)", host: "app.domain.com" },
  { id: "a4", time: "13:12", kind: "tunnel", text: "Tunnel connected: sari → :5173", host: "staging.domain.com" },
  { id: "a5", time: "11:32", kind: "rollback", text: "Rolled back v12 → v11 after 6.2% 5xx", host: "app.domain.com" },
  { id: "a6", time: "11:20", kind: "waf", text: "312 SQLi attempts blocked from AS14061", host: "app.domain.com" },
];

/* ---------- Services: backends registered by hand ---------- */

const svc = (
  k: number,
  name: string,
  url: string,
  health: Service["health"],
  p95: number,
  rps: number,
  tags: string[],
  extra: Partial<Service> = {},
): Service => ({
  id: `svc_${name}`,
  name,
  url,
  health_path: "/healthz",
  interval_s: 10,
  timeout_s: 3,
  skip_tls_verify: false,
  tags,
  health,
  p95_ms: p95,
  rps,
  series: series(k * 5 + 2, Math.max(p95, 4), Math.max(p95 * 0.35, 3), 24),
  ...extra,
});

export const services: Service[] = [
  svc(1, "abc-1", "http://172.18.0.2:3000", "draining", 164, 57, ["app", "v1.8"]),
  svc(2, "abc-2", "http://172.18.0.3:3000", "healthy", 112, 227, ["app", "v1.9"]),
  svc(3, "abc-shadow", "http://172.18.0.4:3000", "healthy", 131, 284, ["app", "rc"]),
  svc(4, "api-3", "http://172.18.0.8:8080", "degraded", 64, 1120, ["api"]),
  svc(5, "stg-1", "http://172.18.0.12:3000", "healthy", 210, 18, ["staging"]),
  svc(6, "app-pr-42", "http://172.18.0.21:3000", "healthy", 95, 2, ["preview"]),
  svc(7, "backend-abc", "http://172.16.5.153:8000", "healthy", 48, 0, ["vm"], { notes: "Runs on the old VM, not in Docker." }),
  svc(8, "payments", "https://pay.partner.example", "healthy", 310, 0, ["external"], { health_path: "/status", host_header: "pay.partner.example" }),
  svc(9, "legacy-php", "http://10.0.4.20", "down", 0, 0, ["vm", "legacy"], { notes: "Retired. Kept for rollback." }),
];

/* ---------- Richer telemetry for the charts ---------- */

/** 24 hours of requests per second per domain, one point per 30 minutes, with a daily curve. */
export const traffic24h: Record<string, number[]> = Object.fromEntries(
  domains.map((d, k) => [
    d.id,
    series(k * 7 + 3, d.stats.rps, d.stats.rps * 0.25, 48).map((v, i) => Math.round(v * (0.55 + 0.45 * Math.sin(((i - 14) / 48) * Math.PI * 2) ** 2 + 0.25))),
  ]),
);

export const hours = ["00:00", "06:00", "12:00", "18:00", "Now"];

export const statusMix: Record<string, { name: string; value: number; color: string }[]> = Object.fromEntries(
  domains.map((d) => [
    d.id,
    [
      { name: "2xx success", value: 100 - d.stats.error_pct * 3 - 4, color: "var(--accent)" },
      { name: "3xx redirect", value: 3, color: "#7c8aa5" },
      { name: "4xx client", value: d.stats.error_pct * 2 + 1, color: "#e2b04a" },
      { name: "5xx server", value: d.stats.error_pct, color: "var(--err)" },
    ],
  ]),
);

export const latencyPct: Record<string, { name: string; value: number }[]> = Object.fromEntries(
  domains.map((d) => [
    d.id,
    [
      { name: "p50", value: Math.round(d.stats.p95_ms * 0.35) },
      { name: "p90", value: Math.round(d.stats.p95_ms * 0.78) },
      { name: "p95", value: d.stats.p95_ms },
      { name: "p99", value: Math.round(d.stats.p95_ms * 2.4) },
    ],
  ]),
);

export const topPaths: Record<string, { name: string; value: number }[]> = {
  app: [
    { name: "/api/products", value: 92 },
    { name: "/api/cart", value: 61 },
    { name: "/api/checkout", value: 38 },
    { name: "/assets/*", value: 54 },
    { name: "/", value: 27 },
  ],
  api: [
    { name: "/v2/orders/:id", value: 410 },
    { name: "/v2/users/me", value: 266 },
    { name: "/v2/sessions", value: 190 },
    { name: "/v2/catalog", value: 154 },
  ],
  staging: [
    { name: "/dashboard", value: 9 },
    { name: "/api/run", value: 5 },
    { name: "/", value: 4 },
  ],
  "pr-42": [{ name: "/", value: 2 }],
};

export const attackCountries = [
  { name: "Germany", value: 412, hint: "DE" },
  { name: "Netherlands", value: 301, hint: "NL" },
  { name: "United States", value: 244, hint: "US" },
  { name: "Singapore", value: 180, hint: "SG" },
  { name: "Indonesia", value: 92, hint: "ID" },
];

export const containerLoad: Record<string, { cpu: number[]; mem: number; memMax: number }> = Object.fromEntries(
  containers.map((c, k) => [
    c.id,
    {
      cpu: c.health === "down" ? new Array(24).fill(0) : series(k * 5 + 1, c.health === "degraded" ? 78 : 32, 22, 24).map((v) => Math.min(100, v)),
      mem: c.health === "down" ? 0 : 180 + ((k * 137) % 420),
      memMax: 1024,
    },
  ]),
);

export const wafRules = [
  { id: "r1", kind: "Block country", target: "KP, IR", hits: 41 },
  { id: "r2", kind: "Block network", target: "AS14061", hits: 312 },
  { id: "r3", kind: "Allow on path", target: "941100 on /api/comments", hits: 18 },
];

export function getDomain(id: string): Domain | undefined {
  return domains.find((d) => d.id === id);
}
