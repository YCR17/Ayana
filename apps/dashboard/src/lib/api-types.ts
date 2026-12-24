// Shapes the Go control plane sends (pkg/config, internal/telemetry). Keep in step with Go.

import type { PipelineConfig } from "./types";

export type ApiNodeKind =
  | "router"
  | "splitter"
  | "switch"
  | "allow"
  | "query"
  | "signed"
  | "webhook"
  | "queue"
  | "forward_auth"
  | "tap"
  | "alert"
  | "bot_check"
  | "images"
  | "client_cert"
  | "static"
  | "match"
  | "upstream"
  | "mirror"
  | "mock"
  | "chaos"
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
  | "condition"
  | "port"
  | "https";

/** A step switched off: "pass" lets requests through as if it weren't there, "block" stops them (503). */
export type ApiStepState = "" | "pass" | "block";

/** A login step's people, API keys or token (pkg/config Auth). Hashes never come back. */
export interface ApiAuth {
  kind: "basic" | "api_key" | "jwt";
  realm?: string;
  /** password: write-only, sent once and hashed on the edge */
  users: { name: string; password?: string }[];
  api_header?: string;
  /** key: write-only, sent once and hashed on the edge; prefix is its start, to tell keys apart */
  api_keys: { id: string; label: string; prefix?: string; key?: string; created?: string; last_used?: string }[];
  jwt?: { jwks_url: string; issuer: string; audience: string; header: string };
  skip_paths: string[];
}

export interface ApiWafSettings {
  enabled?: boolean;
  mode: "detection" | "prevention";
  ruleset: string;
  paranoia: number;
  anomaly_threshold: number;
  exclusions: { rule_id: string; path: string }[];
}

export interface ApiGeoSettings {
  enabled?: boolean;
  mode: "block" | "allow";
  block_countries: string[];
  block_asn: string[];
  allow_ips: string[];
}

/** One find and replace of a body rewrite. With regex, find is RE2 and replace may use $1 or ${name}. */
export interface BodyRule {
  find: string;
  replace: string;
  regex?: boolean;
  ignore_case?: boolean;
}

/** What a match step compares (pkg/config Match*). Missing is a header or cookie. */
export type MatchOn = "header" | "path" | "method" | "query" | "ip" | "country" | "schedule" | "origin";

/** Where a request came from, for a match on origin (pkg/config Origin*). */
export type OriginKind = "tunnel" | "lan" | "local" | "internet";

export interface ApiNode {
  id: string;
  kind: ApiNodeKind;
  /** missing or "": on */
  state?: ApiStepState;
  service_id?: string;
  address?: string;
  drain_timeout_sec?: number;
  circuit_breaker?: { error_threshold_pct: number; cooldown_sec: number };
  match_on?: MatchOn;
  header?: string;
  value?: string;
  days?: number[];
  /** match on origin: addresses and ranges the connection itself comes from (the tunnel, not the visitor in a header) */
  conn_from?: string[];
  /** match on origin, tunnel kind: when set, the tunnel must also connect from one of these addresses */
  tunnel_from?: string[];
  time_from?: string;
  time_to?: string;
  tz?: string;
  strip_prefix?: string;
  add_prefix?: string;
  set_request_headers?: Record<string, string>;
  remove_request_headers?: string[];
  set_response_headers?: Record<string, string>;
  remove_response_headers?: string[];
  /** body_rewrite: find and replace in text answers, in order */
  body_rules?: BodyRule[];
  /** media types it touches; empty: HTML, CSS, JS, JSON, XML, SVG, plain text */
  body_types?: string[];
  /** largest answer it rewrites, in KB (0: 2048) */
  body_max_kb?: number;
  /** a redirect's Location and a cookie's Path starting with this… */
  location_from?: string;
  /** …start with this instead */
  location_to?: string;
  balance?: "round_robin" | "least_conn" | "sticky" | "random";
  /** split: keep a visitor on the same cable, by address or by a cookie only the edge can write */
  sticky_by?: "" | "ip" | "cookie";
  /** ban: paths no real visitor asks for (empty: the built-in list: /.env*, /.git/*, …) */
  ban_paths?: string[];
  /** ban: minutes a caught visitor stays off (0: 30) */
  ban_minutes?: number;
  /** ban: seconds a caught request is kept waiting before the answer, up to 10 (0: none) */
  ban_tarpit_sec?: number;
  /** ban: refused answers (401, 403, 404, firewall) in a minute that also get a ban (0: off) */
  ban_strikes?: number;
  /** ban: someone already banned gets the refusal instead of the caught cable */
  ban_refuse?: boolean;
  /** cors: origins that may call, e.g. https://app.example.com or https://*.example.com */
  cors_origins?: string[];
  cors_methods?: string[];
  cors_headers?: string[];
  cors_credentials?: boolean;
  cors_max_age_s?: number;
  /** body_limit: biggest request body, in KB */
  max_body_kb?: number;
  retries?: number;
  timeout_ms?: number;
  limit_rps?: number;
  limit_burst?: number;
  /** who counts as one: their address (default), an API key header or another header */
  limit_key?: "ip" | "api_key" | "header";
  limit_header?: string;
  /** 429 (default) or 503 */
  limit_status?: number;
  /** a login with people, API keys or a JWT; without it, one person (login_user) */
  auth?: ApiAuth;
  login_user?: string;
  /** write-only: sent once, hashed on the edge */
  login_password?: string;
  /** in answers: a password is set */
  has_login?: boolean;
  cache_ttl_s?: number;
  /** bigger answers pass uncached (0: 512) */
  cache_max_kb?: number;
  /** path prefixes it keeps; empty: every GET */
  cache_paths?: string[];
  /** identical GETs at once share one call to the service */
  cache_coalesce?: boolean;
  /** seconds past its time an answer may still stand in for a failing service */
  cache_stale_s?: number;
  waf?: ApiWafSettings;
  geo?: ApiGeoSettings;
  /** clean: what it masks in answers its rules clean (the rules are the site's response_sanitizer) */
  masking?: { mask_pii: boolean; mask_cards: boolean; mask_tokens: boolean };
  /** condition: its rules, tried top to bottom; each has its own cable (edge branch = the rule's id), the rest take "else" */
  rules?: ApiRule[];
  /** split, balance switched off and letting traffic through: the cable everything takes (empty: the biggest share, the first) */
  pass_to?: string;
  /** forward_auth: headers of the sign-in server's answer passed on to the service */
  copy_headers?: string[];
  /** client_cert: the CA (PEM) a caller's certificate must come from */
  ca_pem?: string;
  /** alert: where to say it, the telegram chat, and the share of failed answers (percent) */
  alert_via?: "webhook" | "discord" | "telegram";
  chat_id?: string;
  error_percent?: number;
  /** bot_check: ask every visitor, not only scripts; let search engines by */
  challenge_all?: boolean;
  allow_crawlers?: boolean;
  /** splitter: the cable to the new version, ramped by itself; its limits */
  canary?: string;
  canary_minutes?: number;
  canary_errors?: number;
  canary_ms?: number;
  /** images: widest sent (0: as is), WebP where read, quality of what is drawn again */
  max_width?: number;
  webp?: boolean;
  quality?: number;
  /** static: the file manager folder served, and whether unknown addresses get index.html */
  folder?: string;
  spa?: boolean;
  /** signed and webhook: the shared key; write-only, has_secret says one is stored */
  secret?: string;
  has_secret?: boolean;
  /** webhook: how the sender signs, and for "hmac" the header that carries the signature */
  scheme?: "github" | "stripe" | "midtrans" | "hmac";
  signature_header?: string;
  /** query: parameters to set and remove */
  set_query?: Record<string, string>;
  remove_query?: string[];
  /** switch: times of day when another exit is taken by itself (days: 0 Sunday; none = every day), in tz */
  schedule?: { exit: string; from: string; to: string; days?: number[] }[];
  /** switch: the cable every request takes (its edge id); empty: none picked */
  active?: string;
  /** maintenance: who still gets through; limit, login, firewall: who skips the check */
  allow_ips?: string[];
  max_active?: number;
  sample_rate_pct?: number;
  mock_status?: number;
  mock_body?: string;
  mock_content_type?: string;
  latency_ms?: number;
  error_rate_pct?: number;
  error_status?: number;
  redirect_url?: string;
  redirect_code?: number;
  keep_path?: boolean;
  tunnel_id?: string;
  x: number;
  y: number;
}

/** One row of a condition: what it checks (match steps, all must match), what it does, and its own cable. */
export interface ApiRule {
  id: string;
  name?: string;
  /** "pass": switched off, skipped */
  state?: "" | "pass";
  match: ApiNode[];
  steps: ApiNode[];
}

export interface ApiEdge {
  id: string;
  from: string;
  to: string;
  weight?: number;
  /** a switch's cable: what that exit is called */
  name?: string;
  /** a match's or a condition's "else" cable, a shadow copy's "copy" cable, or a condition rule's id */
  branch?: string;
}

export interface ApiSanitizerRule {
  id: string;
  match_status: number[];
  match_content_type: string;
  action: "mutate_json" | "allowlist" | "rewrite";
  operations?: { op: "replace" | "delete" | "inject"; path: string; value?: string }[];
  allow_keys?: string[];
  rewrite_body?: string;
  rewrite_content_type?: string;
}

export type ApiPipeline = Omit<PipelineConfig, "sanitizer" | "auth"> & {
  sanitizer: { enabled: boolean; mask_pii: boolean; mask_cards: boolean; mask_tokens: boolean };
  auth: Omit<PipelineConfig["auth"], "users" | "api_keys"> & {
    users: { name: string }[];
    api_keys: { id: string; label: string; prefix: string; created: string; last_used?: string }[];
  };
};

export interface ApiStats {
  rps: number;
  p95_ms: number;
  error_pct: number;
  series?: number[];
  /** per check, requests it acted on in the last minute: rate_limit, geo_ip, waf, auth, loop, cache_hit, cleaned */
  checks?: Record<string, number>;
}

export type ApiAccess = "tunnel" | "direct" | "local";

export type ApiCertMode = "auto" | "internal" | "wildcard" | "upload" | "none";

/** How a site gets HTTPS. Private keys and DNS tokens never come back; has_* say one is stored. */
export interface ApiCert {
  mode: ApiCertMode | string;
  cert_pem?: string;
  key_pem?: string;
  dns_provider?: string;
  dns_token?: string;
  has_key?: boolean;
  has_token?: boolean;
}

export interface ApiDomain {
  id: string;
  host: string;
  access?: ApiAccess;
  aliases: string[];
  cert: ApiCert;
  pipeline: ApiPipeline;
  /**
   * unplugged: the cable from the site into its first step in front was removed; requests go
   * nowhere (502 site_not_connected) and the steps keep their cables (pkg/config RouteGraph).
   */
  routes: { nodes: ApiNode[]; edges: ApiEdge[]; unplugged?: boolean; entry?: string };
  placeholder: { kind: "soon" | "404" | "redirect"; url?: string };
  response_sanitizer: ApiSanitizerRule[];
  version: number;
  updated_at: string;
  stats?: ApiStats;
  waf?: ApiWafCounts;
}

/** One request the firewall flagged (Coraza + OWASP CRS). */
export interface ApiWafEvent {
  id: string;
  ray_id: string;
  time: string;
  domain_id: string;
  host: string;
  method: string;
  path: string;
  rule_id: string;
  rule_msg: string;
  category: "SQLi" | "XSS" | "RCE" | "LFI" | "Protocol";
  severity: number;
  action: "logged" | "blocked";
  client_ip: string;
  country: string;
  variable: string;
  payload: string;
  match: { start: number; end: number };
  rules: string[];
}

export interface ApiWafCounts {
  blocked: number;
  logged: number;
  by_category: Record<string, number>;
  /** flagged requests per hour, last 24, oldest first */
  hourly: number[];
}

export interface ApiCertStatus {
  site_id: string;
  host: string;
  mode: string;
  status: "active" | "pending" | "error" | "expired" | "none" | "off";
  issuer?: string;
  not_after?: string;
  names?: string[];
  error?: string;
}

export interface ApiCertificates {
  https: boolean;
  error: string;
  certificates: ApiCertStatus[];
}

export interface ApiService {
  id: string;
  name: string;
  url: string;
  health_path: string;
  health_tcp?: boolean;
  interval_s: number;
  timeout_s: number;
  skip_tls_verify: boolean;
  host_header?: string;
  tags: string[];
  notes?: string;
  health?: "healthy" | "down" | "unknown";
  breaker_open?: boolean;
  in_flight?: number;
  used_by?: string[];
  /** over the last minute: requests per second, the p95 time, errors, and requests each second */
  rps?: number;
  p95_ms?: number;
  error_pct?: number;
  series?: number[];
}

export interface ApiRecord {
  ray_id: string;
  time: string;
  domain_id: string;
  host: string;
  method: string;
  path: string;
  status: number;
  latency_ms: number;
  upstream: string;
  client_ip: string;
  country?: string;
  scheme?: string;
  via_proxy?: boolean;
  cf_ray?: string;
  blocked?: string;
  request_headers?: Record<string, string>;
  sanitized: boolean;
  raw_response?: string;
  sanitized_response?: string;
}

export interface ApiSnapshot {
  id: number;
  domain_id: string;
  version: number;
  author: string;
  summary: string;
  config: ApiDomain;
  created_at: string;
}

/** The whole edge: what a backup holds and what an edge-wide snapshot records. */
export interface ApiEdgeState {
  sites: ApiDomain[];
  services: ApiService[];
}

/** One point on the Topology timeline. */
export interface ApiEdgeSnapshot {
  id: number;
  author: string;
  summary: string;
  sites: number;
  services: number;
  created_at: string;
  state?: ApiEdgeState;
}

export interface ApiChange {
  kind: "site" | "service";
  id: string;
  name: string;
  op: "added" | "changed" | "removed";
}

export interface ApiBackup {
  format: string;
  created_at: string;
  state: ApiEdgeState;
}

export interface ApiDiagnostics {
  misrouted_hosts: Record<string, number>;
  trusted_proxies: string[];
}
