// Mirrors pkg/config (Go). Keep field names identical to the JSON schema.

export type WafMode = "detection" | "prevention";

export interface BasicUser {
  name: string;
  /** bcrypt hash; the plain password never leaves the browser form */
  hash: string;
}

export interface ApiKey {
  id: string;
  label: string;
  prefix: string;
  created: string;
  last_used?: string;
}

export interface WafExclusion {
  rule_id: string;
  path: string;
}

export interface PipelineConfig {
  tls: { enabled: true; force_https: boolean; hsts: boolean; min_version: "1.2" | "1.3"; http3: boolean; as_step?: boolean };
  rate_limit: {
    enabled: boolean;
    rps: number;
    burst: number;
    key: "ip" | "api_key" | "header";
    key_header?: string;
    status: 429 | 503;
  };
  geo_ip: { enabled: boolean; mode: "block" | "allow"; block_countries: string[]; block_asn: string[]; allow_ips: string[] };
  waf: { enabled: boolean; mode: WafMode; ruleset: string; paranoia: 1 | 2 | 3 | 4; anomaly_threshold: number; exclusions: WafExclusion[] };
  auth: {
    enabled: boolean;
    kind?: "basic" | "api_key" | "jwt";
    realm: string;
    users: BasicUser[];
    api_header: string;
    api_keys: ApiKey[];
    jwt: { jwks_url: string; issuer: string; audience: string; header: string };
    skip_paths: string[];
  };
  /** GET responses kept at the edge; identical requests in flight share one call to the service */
  cache: { enabled: boolean; ttl_s: number; max_body_kb: number; paths: string[]; coalesce: boolean };
  sanitizer: { enabled: boolean; rules: number; mask_pii: boolean; mask_cards: boolean; mask_tokens: boolean };
}

export const cacheDefaults: PipelineConfig["cache"] = { enabled: false, ttl_s: 60, max_body_kb: 512, paths: [], coalesce: true };

export type PipelineSlotId = keyof PipelineConfig;

export interface CircuitBreaker {
  error_threshold_pct: number;
  cooldown_sec: number;
}

export interface Upstream {
  id: string;
  target: string;
  weight: number;
  drain_timeout_sec?: number;
  circuit_breaker?: CircuitBreaker;
}

export interface DevOverride {
  header: string;
  value: string;
  tunnel_id: string;
}

export interface ShadowMirror {
  target: string;
  sample_rate_pct: number;
}

export interface SanitizerOperation {
  op: "replace" | "delete" | "inject";
  path: string;
  value?: string;
}

export interface SanitizerRule {
  id: string;
  match_status: number[];
  match_content_type: string;
  action: "rewrite" | "mutate_json" | "allowlist";
  operations?: SanitizerOperation[];
  allow_keys?: string[];
}

export type Health = "healthy" | "degraded" | "down" | "draining" | "unknown";

export interface EdgeStats {
  rps: number;
  p95_ms: number;
  error_pct: number;
  /** last 30 samples of rps, oldest first */
  series: number[];
}

export interface Domain {
  id: string;
  host: string;
  /** none: no certificate on this edge (a tunnel does HTTPS, or Ayana runs without -https) */
  tls: "active" | "pending" | "error" | "none";
  tls_expires_in_days: number;
  pipeline: PipelineConfig;
  strategy: "weighted" | "active";
  upstreams: Upstream[];
  dev_overrides: DevOverride[];
  shadow_mirrors: ShadowMirror[];
  response_sanitizer: SanitizerRule[];
  stats: EdgeStats;
  waf_blocked_24h: number;
  /** set when the domain came from the control plane API */
  version?: number;
  raw?: import("./api-types").ApiDomain;
}

/** A backend the operator registers by hand: any URL or host:port, wherever it runs. */
export interface Service {
  id: string;
  name: string;
  url: string;
  health_path: string;
  /** Only check that the port accepts a connection; no HTTP request (WebSocket-only ports). */
  health_tcp?: boolean;
  interval_s: number;
  timeout_s: number;
  skip_tls_verify: boolean;
  host_header?: string;
  tags: string[];
  notes?: string;
  // live, from health checks and traffic
  health: Health;
  p95_ms: number;
  rps: number;
  series: number[];
}

export interface Container {
  id: string;
  name: string;
  image: string;
  ip: string;
  port: number;
  health: Health;
  uptime: string;
  labels: Record<string, string>;
  attached_to?: string;
}

export interface RequestRecord {
  ray_id: string;
  time: string;
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  host: string;
  path: string;
  status: number;
  latency_ms: number;
  upstream: string;
  client_ip: string;
  country: string;
  /** what the visitor used, even when a tunnel spoke plain http to Ayana */
  scheme?: string;
  /** came through a trusted proxy such as cloudflared */
  via_proxy?: boolean;
  cf_ray?: string;
  sanitized: boolean;
  waf?: { rule_id: string; action: "logged" | "blocked" };
  request_headers: Record<string, string>;
  request_body?: string;
  raw_response?: string;
  sanitized_response?: string;
}

export interface WafEvent {
  id: string;
  time: string;
  host: string;
  method: string;
  path: string;
  rule_id: string;
  rule_msg: string;
  category: "SQLi" | "XSS" | "RCE" | "LFI" | "Protocol";
  action: "logged" | "blocked";
  client_ip: string;
  country: string;
  payload: string;
  match: { start: number; end: number };
}

export interface Snapshot {
  id: string;
  version: number;
  time: string;
  author: string;
  host: string;
  summary: string;
  current: boolean;
  error_pct_after?: number;
  diff: { kind: "add" | "remove" | "context"; line: string }[];
}

export interface Tunnel {
  id: string;
  tag: string;
  host: string;
  local_port: number;
  developer: string;
  connected_since: string;
  rps: number;
  client: string;
}

export interface ActivityItem {
  id: string;
  time: string;
  kind: "deploy" | "circuit" | "waf" | "tunnel" | "rollback";
  text: string;
  host: string;
}
