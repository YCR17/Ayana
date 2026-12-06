"use client";

import { useContext, useEffect, useState } from "react";
import { Link } from "@/lib/nav";
import { Check, Copy, KeyRound, Plus, RotateCw, Trash2, X } from "lucide-react";
import type { PipelineConfig, PipelineSlotId } from "@/lib/types";
import { cn } from "@/lib/format";
import { ChipInput, Choice, Group, ToggleRow } from "@/components/ui/form-bits";
import { EditorContext, useEditor } from "./store";
import { api, apiEnabled, type ApiError } from "@/lib/api";
import type { ApiDomain } from "@/lib/api-types";

const names: Record<PipelineSlotId, string> = {
  tls: "HTTPS",
  rate_limit: "Rate limit",
  geo_ip: "Country and IP filter",
  waf: "Firewall",
  auth: "Login wall",
  cache: "Edge cache",
  sanitizer: "Clean errors",
};

function Head({ id }: { id: PipelineSlotId }) {
  const select = useEditor((s) => s.select);
  const on = useEditor((s) => s.pipeline[id].enabled);
  const setSlot = useEditor((s) => s.setSlot);
  return (
    <div className="flex items-center gap-3 border-b border-line px-6 pt-6 pb-5">
      <h2 className="display min-w-0 flex-1 truncate text-[20px]">{names[id]}</h2>
      {id !== "tls" && (
        <button
          type="button"
          onClick={() => setSlot(id, { enabled: !on } as Partial<PipelineConfig[typeof id]>, `${names[id]} ${on ? "off" : "on"}`)}
          className={cn("h-8 rounded-full px-3.5 text-[13px] font-medium transition-colors", on ? "bg-ink text-white" : "bg-surface-2 text-ink-2 hover:bg-line-strong")}
          aria-pressed={on}
        >
          {on ? "On" : "Off"}
        </button>
      )}
      <button type="button" onClick={() => select(null)} aria-label="Close" className="btn btn--quiet -mr-2 size-9 px-0">
        <X size={16} />
      </button>
    </div>
  );
}

function Num({ id, label, value, unit, onCommit, min = 0, max }: { id: string; label: string; value: number; unit?: string; onCommit: (v: number) => void; min?: number; max?: number }) {
  const [err, setErr] = useState<string | null>(null);
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <div className="relative">
        <input
          id={id}
          key={value}
          className="input num pr-14"
          inputMode="numeric"
          defaultValue={value}
          aria-invalid={!!err}
          onBlur={(e) => {
            const v = Number(e.target.value);
            if (Number.isNaN(v) || v < min || (max !== undefined && v > max)) return setErr(`Use a number from ${min}${max !== undefined ? ` to ${max}` : " up"}`);
            setErr(null);
            if (v !== value) onCommit(v);
          }}
        />
        {unit && <span className="pointer-events-none absolute top-1/2 right-3 -translate-y-1/2 text-[13px] text-muted">{unit}</span>}
      </div>
      {err && <p className="text-[13px] text-err">{err}</p>}
    </div>
  );
}

function Text({ id, label, value, onCommit, placeholder, type = "text" }: { id: string; label: string; value: string; onCommit: (v: string) => void; placeholder?: string; type?: string }) {
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <input id={id} key={value} type={type} className="input" defaultValue={value} placeholder={placeholder} onBlur={(e) => e.target.value !== value && onCommit(e.target.value.trim())} />
    </div>
  );
}

/* ---------------- HTTPS ---------------- */

function Https() {
  const p = useEditor((s) => s.pipeline.tls);
  const domain = useEditor((s) => s.domain);
  const setSlot = useEditor((s) => s.setSlot);
  const [renewed, setRenewed] = useState(false);
  const set = (patch: Partial<PipelineConfig["tls"]>, note: string) => setSlot("tls", patch, note);
  const days = domain.tls_expires_in_days;

  return (
    <>
      <Group title="Certificate">
        <div className="tile !p-4">
          <div className="flex items-baseline justify-between">
            <span className="font-medium">{domain.tls === "active" ? "Valid" : "Being issued"}</span>
            <span className="text-[13px] text-muted">Let’s Encrypt</span>
          </div>
          <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-surface-2">
            <div className={cn("h-full rounded-full", days < 15 ? "bg-warn" : "bg-ok")} style={{ width: `${(days / 90) * 100}%` }} />
          </div>
          <p className="mt-2 text-[13px] text-muted">
            {days} of 90 days left · renews itself at 30
          </p>
        </div>
        <button type="button" className="btn btn--secondary self-start" onClick={() => setRenewed(true)} disabled={renewed}>
          {renewed ? <Check size={15} /> : <RotateCw size={15} />} {renewed ? "Renewal queued" : "Renew now"}
        </button>
      </Group>
      <Group title="Connections">
        <ToggleRow label="Send HTTP to HTTPS" hint="Visitors on http:// get a 308 redirect." checked={p.force_https} onChange={(v) => set({ force_https: v }, `HTTPS redirect ${v ? "on" : "off"}`)} />
        <ToggleRow label="HSTS" hint="Browsers remember to use HTTPS for a year." checked={p.hsts} onChange={(v) => set({ hsts: v }, `HSTS ${v ? "on" : "off"}`)} />
        <ToggleRow label="HTTP/3" hint="Faster on mobile networks." checked={p.http3} onChange={(v) => set({ http3: v }, `HTTP/3 ${v ? "on" : "off"}`)} />
        <Choice
          label="Oldest TLS version allowed"
          value={p.min_version}
          options={[
            { value: "1.2", label: "TLS 1.2", hint: "Works with older devices" },
            { value: "1.3", label: "TLS 1.3", hint: "Modern browsers only" },
          ]}
          onChange={(v) => set({ min_version: v }, `Minimum TLS → ${v}`)}
        />
      </Group>
    </>
  );
}

/* ---------------- Rate limit ---------------- */

function RateLimit() {
  const p = useEditor((s) => s.pipeline.rate_limit);
  const setSlot = useEditor((s) => s.setSlot);
  const set = (patch: Partial<PipelineConfig["rate_limit"]>, note: string) => setSlot("rate_limit", patch, note);
  const who = p.key === "ip" ? "Each visitor IP" : p.key === "api_key" ? "Each API key" : `Each value of ${p.key_header || "the header"}`;

  return (
    <>
      <div className="tile !p-4">
        <p className="text-[14px] text-ink-2">
          {who} may send <strong className="font-medium text-ink">{p.rps} requests a second</strong>, with short bursts up to{" "}
          <strong className="font-medium text-ink">{p.burst}</strong>. After that it gets a {p.status}.
        </p>
        {/* the bucket: steady rate filling, burst as capacity */}
        <div className="mt-4 flex h-12 items-end gap-[3px]">
          {Array.from({ length: 24 }, (_, i) => {
            const h = Math.min(100, (p.rps / p.burst) * 100 * (0.6 + ((i * 7) % 9) / 10));
            return <span key={i} className={cn("flex-1 rounded-t-[2px]", i > 18 ? "bg-err/70" : "bg-accent/70")} style={{ height: `${i > 18 ? 100 : h}%` }} />;
          })}
        </div>
      </div>
      <Group title="Limit">
        <div className="grid grid-cols-2 gap-3">
          <Num id="rl-rps" label="Per second" value={p.rps} min={1} onCommit={(v) => set({ rps: v }, `Rate limit → ${v}/s`)} />
          <Num id="rl-burst" label="Short burst" value={p.burst} min={1} onCommit={(v) => set({ burst: v }, `Burst → ${v}`)} />
        </div>
      </Group>
      <Group title="Count requests per">
        <Choice
          value={p.key}
          options={[
            { value: "ip", label: "IP address" },
            { value: "api_key", label: "API key" },
            { value: "header", label: "Header" },
          ]}
          onChange={(v) => set({ key: v }, `Rate limit per ${v}`)}
        />
        {p.key === "header" && <Text id="rl-header" label="Header name" value={p.key_header ?? ""} placeholder="X-Customer-Id" onCommit={(v) => set({ key_header: v }, `Rate limit header → ${v}`)} />}
      </Group>
      <Group title="Over the limit, answer">
        <Choice
          value={p.status}
          options={[
            { value: 429, label: "429", hint: "Too many requests" },
            { value: 503, label: "503", hint: "Service unavailable" },
          ]}
          onChange={(v) => set({ status: v }, `Rate limit status → ${v}`)}
        />
      </Group>
    </>
  );
}

/* ---------------- Country and IP ---------------- */

const countryCode = (v: string) => v.trim().toUpperCase();

function Geo() {
  const p = useEditor((s) => s.pipeline.geo_ip);
  const setSlot = useEditor((s) => s.setSlot);
  const set = (patch: Partial<PipelineConfig["geo_ip"]>, note: string) => setSlot("geo_ip", patch, note);

  return (
    <>
      <Group title="Countries">
        <Choice
          value={p.mode}
          options={[
            { value: "block", label: "Block these", hint: "Everyone else gets in" },
            { value: "allow", label: "Only these", hint: "Everyone else is blocked" },
          ]}
          onChange={(v) => set({ mode: v }, v === "allow" ? "Allow listed countries only" : "Block listed countries")}
        />
        <ChipInput
          id="geo-countries"
          label={p.mode === "allow" ? "Allowed countries" : "Blocked countries"}
          values={p.block_countries}
          onChange={(v) => set({ block_countries: v }, "Country list changed")}
          placeholder="Type a code, like RU, and press Enter"
          normalize={countryCode}
          validate={(v) => (/^[A-Z]{2}$/.test(v) ? null : "Use a two-letter country code")}
          suggestions={p.mode === "allow" ? ["ID", "SG", "MY", "US"] : ["CN", "RU", "KP", "IR"]}
        />
      </Group>
      <Group title="Networks" hint="Block whole hosting providers or data centres by their ASN.">
        <ChipInput
          id="geo-asn"
          label="Blocked networks"
          values={p.block_asn}
          onChange={(v) => set({ block_asn: v }, "Network list changed")}
          placeholder="AS14061"
          normalize={countryCode}
          validate={(v) => (/^AS\d+$/.test(v) ? null : "Write it as AS followed by digits")}
          suggestions={["AS14061", "AS16509", "AS24940"]}
        />
      </Group>
      <Group title="Always let in" hint="Your office or monitoring, even when its country is blocked.">
        <ChipInput
          id="geo-allow"
          label="IP addresses or ranges"
          values={p.allow_ips}
          onChange={(v) => set({ allow_ips: v }, "Always-allow list changed")}
          placeholder="203.0.113.0/24"
          validate={(v) => (/^[\d.:a-f/]+$/i.test(v) ? null : "Write an IP or a range like 10.0.0.0/8")}
        />
      </Group>
    </>
  );
}

/* ---------------- Firewall ---------------- */

function Firewall() {
  const p = useEditor((s) => s.pipeline.waf);
  const domain = useEditor((s) => s.domain);
  const setSlot = useEditor((s) => s.setSlot);
  const set = (patch: Partial<PipelineConfig["waf"]>, note: string) => setSlot("waf", patch, note);
  const [rule, setRule] = useState("");
  const [path, setPath] = useState("");
  const [err, setErr] = useState<string | null>(null);

  return (
    <>
      <Group title="When an attack matches">
        <Choice
          value={p.mode}
          options={[
            { value: "detection", label: "Watch", hint: "Log it, let it through" },
            { value: "prevention", label: "Block", hint: "Answer 403" },
          ]}
          onChange={(v) => set({ mode: v }, `Firewall → ${v === "prevention" ? "block" : "watch"}`)}
        />
      </Group>
      <Group title="Strictness" hint="Higher levels catch more, and block more real visitors by mistake.">
        <Choice
          value={p.paranoia}
          options={[
            { value: 1, label: "1", hint: "Default" },
            { value: 2, label: "2", hint: "Stricter" },
            { value: 3, label: "3", hint: "Banking" },
            { value: 4, label: "4", hint: "Paranoid" },
          ]}
          onChange={(v) => set({ paranoia: v }, `Paranoia level → ${v}`)}
        />
        <Num id="waf-threshold" label="Block when the anomaly score reaches" value={p.anomaly_threshold} min={1} max={100} onCommit={(v) => set({ anomaly_threshold: v }, `Anomaly threshold → ${v}`)} />
      </Group>
      <Group title={`Exceptions · ${p.exclusions.length}`} hint="Turn one rule off on one path, for false positives.">
        <ul className="flex flex-col">
          {p.exclusions.map((x) => (
            <li key={x.rule_id + x.path} className="flex items-center justify-between gap-3 border-b border-line py-2.5 last:border-0">
              <span className="min-w-0 truncate text-[13.5px]">
                Rule <strong className="font-medium">{x.rule_id}</strong> off on {x.path}
              </span>
              <button
                type="button"
                aria-label={`Remove exception ${x.rule_id} on ${x.path}`}
                className="btn btn--quiet size-8 px-0 text-muted"
                onClick={() => set({ exclusions: p.exclusions.filter((y) => y !== x) }, `Exception ${x.rule_id} removed`)}
              >
                <Trash2 size={14} />
              </button>
            </li>
          ))}
        </ul>
        <div className="grid grid-cols-[96px_1fr_auto] gap-2">
          <input aria-label="Rule ID" className="input" placeholder="941100" value={rule} onChange={(e) => (setRule(e.target.value), setErr(null))} />
          <input aria-label="Path" className="input" placeholder="/api/comments" value={path} onChange={(e) => (setPath(e.target.value), setErr(null))} />
          <button
            type="button"
            className="btn btn--secondary px-3"
            aria-label="Add exception"
            onClick={() => {
              if (!/^\d{6}$/.test(rule)) return setErr("Rule IDs have six digits");
              if (!path.startsWith("/")) return setErr("Paths start with /");
              set({ exclusions: [...p.exclusions, { rule_id: rule, path }] }, `Exception ${rule} on ${path}`);
              setRule("");
              setPath("");
            }}
          >
            <Plus size={15} />
          </button>
        </div>
        {err && <p className="text-[13px] text-err">{err}</p>}
      </Group>
      <Link href={`/sites/${domain.id}/security`} className="link self-start text-[13.5px] text-accent">
        See what it caught
      </Link>
    </>
  );
}

/* ---------------- Login wall ---------------- */

function randomKey() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
  return "ayk_" + Array.from({ length: 32 }, () => chars[Math.floor(Math.random() * chars.length)]).join("");
}

function decodeJwt(token: string): { ok: true; claims: Record<string, unknown> } | { ok: false; error: string } {
  const parts = token.trim().replace(/^Bearer\s+/i, "").split(".");
  if (parts.length !== 3) return { ok: false, error: "A JWT has three parts separated by dots" };
  try {
    const json = atob(parts[1].replace(/-/g, "+").replace(/_/g, "/"));
    return { ok: true, claims: JSON.parse(json) };
  } catch {
    return { ok: false, error: "The middle part is not valid base64 JSON" };
  }
}

function Auth() {
  const p = useEditor((s) => s.pipeline.auth);
  const setSlot = useEditor((s) => s.setSlot);
  const domainId = useEditor((s) => s.domain.id);
  const live = useEditor((s) => apiEnabled && !!s.domain.raw);
  const store = useContext(EditorContext)!;
  const set = (patch: Partial<PipelineConfig["auth"]>, note: string) => setSlot("auth", patch, note);
  // Already saved on the edge: update the canvas without counting it as a pending change.
  const setLocal = (patch: Partial<PipelineConfig["auth"]>) =>
    store.setState((s) => ({ pipeline: { ...s.pipeline, auth: { ...s.pipeline.auth, ...patch } } }));
  const kind = p.kind ?? "basic";

  // password users
  const [user, setUser] = useState("");
  const [pass, setPass] = useState("");
  const [userErr, setUserErr] = useState<string | null>(null);
  // api keys
  const [label, setLabel] = useState("");
  const [fresh, setFresh] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  // jwt test
  const [token, setToken] = useState("");
  const test = token ? decodeJwt(token) : null;

  return (
    <>
      <Group title="Ask visitors for">
        <Choice
          value={kind}
          options={[
            { value: "basic", label: "Password" },
            { value: "api_key", label: "API key" },
            { value: "jwt", label: "JWT" },
          ]}
          onChange={(v) => set({ kind: v, enabled: true }, `Login wall → ${v}`)}
        />
      </Group>

      {kind === "basic" && (
        <>
          <Group title="Prompt">
            <Text id="auth-realm" label="Name shown in the browser’s login box" value={p.realm} onCommit={(v) => set({ realm: v }, `Login prompt → ${v}`)} />
          </Group>
          <Group title={`People who can sign in · ${p.users.length}`}>
            {p.users.length === 0 && <p className="text-[13.5px] text-muted">Nobody yet. Add the first person below.</p>}
            <ul className="flex flex-col">
              {p.users.map((u) => (
                <li key={u.name} className="flex items-center justify-between gap-3 border-b border-line py-2.5 last:border-0">
                  <span className="flex items-center gap-2.5">
                    <span className="grid size-7 place-items-center rounded-full bg-ink text-[11px] font-medium text-white uppercase">{u.name[0]}</span>
                    {u.name}
                  </span>
                  <button type="button" aria-label={`Remove ${u.name}`} className="btn btn--quiet size-8 px-0 text-muted" onClick={() => set({ users: p.users.filter((x) => x !== u) }, `Removed login ${u.name}`)}>
                    <Trash2 size={14} />
                  </button>
                </li>
              ))}
            </ul>
            <form
              className="grid grid-cols-[1fr_1fr_auto] gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                if (!/^[\w.-]{2,}$/.test(user)) return setUserErr("Usernames use letters, digits, dots and dashes");
                if (p.users.some((x) => x.name === user)) return setUserErr(`${user} already exists`);
                if (pass.length < 10) return setUserErr("Passwords need at least 10 characters");
                if (live) {
                  // The edge hashes the password and stores it at once; it never comes back.
                  api
                    .post(`/v1/domains/${domainId}/users`, { name: user, password: pass })
                    .then(() => {
                      setLocal({ users: [...p.users, { name: user, hash: "" }] });
                      setUser("");
                      setPass("");
                      setUserErr(null);
                    })
                    .catch((err: ApiError) => setUserErr(err.message));
                  return;
                }
                set({ users: [...p.users, { name: user, hash: "$2b$10$…" }] }, `Added login ${user}`);
                setUser("");
                setPass("");
                setUserErr(null);
              }}
            >
              <input aria-label="Username" className="input" placeholder="Username" autoComplete="off" value={user} onChange={(e) => (setUser(e.target.value), setUserErr(null))} />
              <input aria-label="Password" className="input" type="password" placeholder="Password" autoComplete="new-password" value={pass} onChange={(e) => (setPass(e.target.value), setUserErr(null))} />
              <button type="submit" className="btn btn--secondary px-3" aria-label="Add person">
                <Plus size={15} />
              </button>
            </form>
            {userErr && <p className="text-[13px] text-err">{userErr}</p>}
            <p className="text-[12.5px] text-muted">Passwords are hashed with bcrypt before they are saved.</p>
          </Group>
        </>
      )}

      {kind === "api_key" && (
        <>
          <Group title="Where the key goes">
            <Text id="auth-header" label="Header" value={p.api_header} onCommit={(v) => set({ api_header: v }, `API key header → ${v}`)} />
          </Group>
          <Group title={`Keys · ${p.api_keys.length}`}>
            {fresh && (
              <div className="rounded-lg border border-accent bg-accent-soft p-3">
                <p className="text-[13px] font-medium text-accent">Copy this key now. It is not shown again.</p>
                <div className="mt-2 flex items-center gap-2">
                  <code className="min-w-0 flex-1 truncate font-mono text-[12.5px]">{fresh}</code>
                  <button
                    type="button"
                    className="btn btn--secondary btn--sm"
                    onClick={() => {
                      navigator.clipboard?.writeText(fresh);
                      setCopied(true);
                    }}
                  >
                    {copied ? <Check size={14} /> : <Copy size={14} />} {copied ? "Copied" : "Copy"}
                  </button>
                </div>
              </div>
            )}
            <ul className="flex flex-col">
              {p.api_keys.map((k) => (
                <li key={k.id} className="flex items-center justify-between gap-3 border-b border-line py-2.5 last:border-0">
                  <span className="flex min-w-0 items-center gap-2.5">
                    <KeyRound size={16} className="shrink-0 text-muted" />
                    <span className="min-w-0">
                      <span className="block truncate font-medium">{k.label}</span>
                      <span className="block text-[12.5px] text-muted">
                        {k.prefix}… · made {k.created.toLowerCase()} · {k.last_used ? `used ${k.last_used}` : "never used"}
                      </span>
                    </span>
                  </span>
                  <button type="button" className="btn btn--danger btn--sm" onClick={() => set({ api_keys: p.api_keys.filter((x) => x !== k) }, `Revoked key ${k.label}`)}>
                    Revoke
                  </button>
                </li>
              ))}
            </ul>
            <form
              className="grid grid-cols-[1fr_auto] gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                if (live) {
                  // The edge makes the key and keeps only its hash; this is the one time it is shown.
                  api
                    .post<{ key: string; domain: ApiDomain }>(`/v1/domains/${domainId}/api-keys`, { label: label.trim() })
                    .then((res) => {
                      setLocal({ api_keys: res.domain.pipeline.auth.api_keys.map((k) => ({ ...k })) });
                      setFresh(res.key);
                      setCopied(false);
                      setLabel("");
                    })
                    .catch((err: ApiError) => setUserErr(err.message));
                  return;
                }
                const key = randomKey();
                set({ api_keys: [...p.api_keys, { id: key.slice(-6), label: label.trim() || "Unnamed key", prefix: key.slice(0, 8), created: "Today" }] }, `Created key ${label || "Unnamed key"}`);
                setFresh(key);
                setCopied(false);
                setLabel("");
              }}
            >
              <input aria-label="Key name" className="input" placeholder="Who is it for? e.g. Mobile app" value={label} onChange={(e) => setLabel(e.target.value)} />
              <button type="submit" className="btn btn--secondary">
                <Plus size={15} /> Create key
              </button>
            </form>
          </Group>
        </>
      )}

      {kind === "jwt" && (
        <>
          <Group title="Verify tokens against">
            <Text id="jwt-jwks" label="JWKS URL" type="url" value={p.jwt.jwks_url} placeholder="https://auth.example.com/.well-known/jwks.json" onCommit={(v) => set({ jwt: { ...p.jwt, jwks_url: v } }, "JWKS URL changed")} />
            <div className="grid grid-cols-2 gap-3">
              <Text id="jwt-iss" label="Issuer" value={p.jwt.issuer} placeholder="https://auth.example.com/" onCommit={(v) => set({ jwt: { ...p.jwt, issuer: v } }, "JWT issuer changed")} />
              <Text id="jwt-aud" label="Audience" value={p.jwt.audience} placeholder="api.example.com" onCommit={(v) => set({ jwt: { ...p.jwt, audience: v } }, "JWT audience changed")} />
            </div>
            <Text id="jwt-header" label="Token header" value={p.jwt.header} onCommit={(v) => set({ jwt: { ...p.jwt, header: v } }, `JWT header → ${v}`)} />
          </Group>
          <Group title="Try a token" hint="Paste one to see its claims. Nothing is sent anywhere.">
            <textarea aria-label="Token to try" value={token} onChange={(e) => setToken(e.target.value)} rows={3} placeholder="eyJhbGciOi…" className="input h-auto resize-none py-2 font-mono text-[12.5px]" />
            {test && !test.ok && <p className="text-[13px] text-err">{test.error}</p>}
            {test?.ok && (
              <dl className="grid grid-cols-[90px_1fr] gap-y-1.5 text-[13px]">
                {Object.entries(test.claims)
                  .slice(0, 8)
                  .map(([k, v]) => (
                    <div key={k} className="contents">
                      <dt className="text-muted">{k}</dt>
                      <dd className={cn("truncate", (k === "iss" && v !== p.jwt.issuer) || (k === "aud" && v !== p.jwt.audience) ? "text-err" : "")}>{String(v)}</dd>
                    </div>
                  ))}
              </dl>
            )}
          </Group>
        </>
      )}

      <Group title="Open paths" hint="These skip the login, like health checks or webhooks.">
        <ChipInput
          id="auth-skip"
          label="Paths"
          values={p.skip_paths}
          onChange={(v) => set({ skip_paths: v }, "Open paths changed")}
          placeholder="/health"
          validate={(v) => (v.startsWith("/") ? null : "Paths start with /")}
          suggestions={["/health", "/.well-known/*"]}
        />
      </Group>
    </>
  );
}

/* ---------------- Edge cache ---------------- */

type CacheStats = { entries: number; bytes: number; hits: number; misses: number; coalesced: number };

function Cache() {
  const p = useEditor((s) => s.pipeline.cache);
  const domainId = useEditor((s) => s.domain.id);
  const live = useEditor((s) => apiEnabled && !!s.domain.raw);
  const setSlot = useEditor((s) => s.setSlot);
  const set = (patch: Partial<PipelineConfig["cache"]>, note: string) => setSlot("cache", patch, note);
  const [stats, setStats] = useState<CacheStats | null>(null);
  const [note, setNote] = useState<string | null>(null);

  useEffect(() => {
    if (!live) return;
    let stop = false;
    const pull = () =>
      api
        .get<CacheStats>(`/v1/domains/${domainId}/cache`)
        .then((s) => !stop && setStats(s))
        .catch(() => {});
    void pull();
    const t = setInterval(pull, 3000);
    return () => {
      stop = true;
      clearInterval(t);
    };
  }, [live, domainId]);

  const total = stats ? stats.hits + stats.misses + stats.coalesced : 0;
  const parts = stats
    ? [
        { k: "Served from cache", v: stats.hits, c: "bg-accent" },
        { k: "Shared one call", v: stats.coalesced, c: "bg-ink" },
        { k: "Went to the service", v: stats.misses, c: "bg-surface-2" },
      ]
    : [];

  return (
    <>
      <div className="tile !p-4">
        <p className="text-[14px] text-ink-2">
          Answers to <strong className="font-medium text-ink">GET</strong> requests are kept for <strong className="font-medium text-ink">{p.ttl_s} s</strong>
          {p.coalesce ? ", and identical requests that arrive together share one call to the service." : "."}
        </p>
        {stats && total > 0 ? (
          <>
            <div className="mt-4 flex h-2.5 overflow-hidden rounded-full">
              {parts.map((x) => (
                <span key={x.k} className={x.c} style={{ width: `${(x.v / total) * 100}%` }} />
              ))}
            </div>
            <ul className="mt-3 grid grid-cols-3 gap-2 text-[12px] text-muted">
              {parts.map((x) => (
                <li key={x.k}>
                  <span className="num block text-[15px] font-medium text-ink">{x.v}</span>
                  {x.k}
                </li>
              ))}
            </ul>
          </>
        ) : (
          <p className="mt-2 text-[12.5px] text-muted">{live ? "No cached traffic yet." : "Hit rates show here once the edge serves traffic."}</p>
        )}
      </div>
      <Group title="Keep answers">
        <div className="grid grid-cols-2 gap-3">
          <Num id="c-ttl" label="For" unit="s" value={p.ttl_s} min={1} onCommit={(v) => set({ ttl_s: v }, `Cache for ${v} s`)} />
          <Num id="c-max" label="Up to" unit="KB" value={p.max_body_kb} min={1} onCommit={(v) => set({ max_body_kb: v }, `Cache bodies up to ${v} KB`)} />
        </div>
        <ChipInput
          id="c-paths"
          label="Only these paths (empty = every GET)"
          values={p.paths}
          onChange={(v) => set({ paths: v }, `Cache paths: ${v.join(", ") || "all"}`)}
          placeholder="/api/products"
          normalize={(v) => {
            const t = v.trim();
            return t && !t.startsWith("/") ? `/${t}` : t;
          }}
        />
        <p className="text-[12.5px] text-muted">Never cached: requests with a login or cookie, answers with Set-Cookie or Cache-Control: no-store.</p>
      </Group>
      <Group title="Busy moments">
        <ToggleRow label="Share one call" hint="When many identical requests arrive at once, only one reaches the service." checked={p.coalesce} onChange={(v) => set({ coalesce: v }, `Request sharing ${v ? "on" : "off"}`)} />
      </Group>
      {live && (
        <Group title="Empty the cache">
          <button
            type="button"
            className="btn btn--secondary self-start"
            onClick={() =>
              api
                .post<{ purged: number }>(`/v1/domains/${domainId}/cache/purge`, { prefix: "" })
                .then((r) => setNote(`Removed ${r.purged} answers`))
                .catch((e: ApiError) => setNote(e.status === 404 ? "This edge has no cache yet. Update ayana to use it." : e.message))
            }
          >
            Purge now
          </button>
          {note && <p className="text-[13px] text-muted">{note}</p>}
        </Group>
      )}
    </>
  );
}

/* ---------------- Clean errors ---------------- */

function Sanitizer() {
  const p = useEditor((s) => s.pipeline.sanitizer);
  const domain = useEditor((s) => s.domain);
  const setSlot = useEditor((s) => s.setSlot);
  const set = (patch: Partial<PipelineConfig["sanitizer"]>, note: string) => setSlot("sanitizer", patch, note);

  return (
    <>
      <Group title={`Error rules · ${p.rules}`} hint="Rewrite 4xx and 5xx bodies before visitors see them. The original stays in Requests.">
        <Link href={`/sites/${domain.id}/sanitizer`} className="btn btn--secondary self-start">
          Edit rules
        </Link>
      </Group>
      <Group title="Hide sensitive data in every response">
        <ToggleRow label="Card numbers" hint="4111 1111 1111 1111 → 4111 •••• •••• 1111" checked={p.mask_cards} onChange={(v) => set({ mask_cards: v }, `Card masking ${v ? "on" : "off"}`)} />
        <ToggleRow label="Tokens and secrets" hint="Bearer tokens, API keys, passwords in JSON" checked={p.mask_tokens} onChange={(v) => set({ mask_tokens: v }, `Token masking ${v ? "on" : "off"}`)} />
        <ToggleRow label="Personal data" hint="Emails and phone numbers" checked={p.mask_pii} onChange={(v) => set({ mask_pii: v }, `Personal data masking ${v ? "on" : "off"}`)} />
      </Group>
    </>
  );
}

const bodies: Record<PipelineSlotId, () => React.ReactNode> = {
  tls: Https,
  rate_limit: RateLimit,
  geo_ip: Geo,
  waf: Firewall,
  auth: Auth,
  cache: Cache,
  sanitizer: Sanitizer,
};

export function SlotPanel({ id }: { id: PipelineSlotId }) {
  const Body = bodies[id];
  const on = useEditor((s) => s.pipeline[id].enabled);
  return (
    <>
      <Head id={id} />
      <div className={cn("flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto px-6 py-6 transition-opacity", !on && "opacity-50")}>
        <Body />
      </div>
    </>
  );
}
