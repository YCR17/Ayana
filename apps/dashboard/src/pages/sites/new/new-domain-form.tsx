"use client";

import { useState } from "react";
import { Link, useRouter } from "@/lib/nav";
import { ArrowLeft, Check, Copy, Globe, Loader2, Lock, Route, Shield, TriangleAlert, Waypoints } from "lucide-react";
import { useSystem } from "@/lib/system";
import { useUiDomains, useEdgeData } from "@/lib/edge-data";
import { api, apiEnabled, type ApiError } from "@/lib/api";
import type { ApiDomain, ApiEdge, ApiNode } from "@/lib/api-types";
import { urlPattern, usedBy, useServices } from "@/lib/services-store";
import { useAddedDomains, type AccessKind, type CertKind, type NewDomain, type TargetKind } from "@/lib/added-domains";
import { addressKind, addressWord, isNamed } from "@/lib/site-address";
import { cn } from "@/lib/format";
import { ChipInput, Choice, ToggleRow } from "@/components/ui/form-bits";
import { FormSection } from "@/components/ui/form-section";
import { AccessPicker } from "@/components/sites/access-picker";

// Where Ayana takes visitor traffic on this server when the engine can't say; cloudflared points here.
const PROXY_FALLBACK = import.meta.env.VITE_PROXY_ADDR ??"localhost:8080";

const Section = FormSection;

type DnsResult = { host: string; addresses: string[]; cname: string; public_ips: string[] | null; points_here: boolean; known_public_ip?: boolean; error?: string };

/** Looks the name up from the edge, the way visitors' resolvers would, and says if it lands here. */
function DnsCheck({ host }: { host: string }) {
  const [busy, setBusy] = useState(false);
  const [res, setRes] = useState<DnsResult | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [asked, setAsked] = useState("");
  const stale = asked !== host;

  if (!apiEnabled) return <p className="mt-3 text-[13px] text-muted">Checking DNS needs the engine; this dashboard is running on sample data.</p>;

  const run = async () => {
    setBusy(true);
    setErr(null);
    setRes(null);
    try {
      setRes(await api.post<DnsResult>("/v1/dns/check", { host }));
    } catch (e) {
      setErr((e as ApiError).message);
    } finally {
      setAsked(host);
      setBusy(false);
    }
  };

  const found = res && !res.error && res.addresses.length > 0;
  return (
    <div className="mt-3 flex flex-col gap-2">
      <div>
        <button type="button" className="btn btn--secondary btn--sm" disabled={!host || busy} onClick={() => void run()}>
          {busy ? <Loader2 size={14} className="animate-spin" /> : null} Check DNS
        </button>
      </div>
      {!stale && err && <p className="text-[13px] text-err">{err}</p>}
      {!stale && res && (
        <div className="text-[13px]">
          {res.error ? (
            <p className="flex items-start gap-1.5 text-warn">
              <TriangleAlert size={14} className="mt-0.5 shrink-0" />
              <span>
                {res.host} does not resolve yet. Add the records above; new records can take a few minutes. You can add the site anyway.
                <span className="mt-0.5 block font-mono text-[11.5px] break-all text-muted">{res.error}</span>
              </span>
            </p>
          ) : res.points_here ? (
            <p className="flex items-center gap-1.5 text-ok">
              <Check size={14} /> {res.host} points here ({res.addresses.join(", ")}).
            </p>
          ) : !res.known_public_ip ? (
            <p className="flex items-start gap-1.5 text-warn">
              <TriangleAlert size={14} className="mt-0.5 shrink-0" />
              <span>
                {res.host} resolves to {res.addresses.join(", ")}, but this edge doesn’t know its own public address to compare. Start ayana with -public-ip.
              </span>
            </p>
          ) : (
            found && (
              <p className="flex items-start gap-1.5 text-warn">
                <TriangleAlert size={14} className="mt-0.5 shrink-0" />
                <span>
                  {res.host} points elsewhere: {res.addresses.join(", ")}
                  {res.cname && res.cname !== res.host ? ` (via ${res.cname})` : ""}. Behind Cloudflare’s orange cloud that is expected; otherwise update the record. You can add the site anyway.
                </span>
              </p>
            )
          )}
        </div>
      )}
    </div>
  );
}

function CopyLine({ value, label }: { value: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      aria-label={`Copy ${label ?? value}`}
      className="btn btn--quiet size-8 px-0 text-muted"
      onClick={() => {
        navigator.clipboard?.writeText(value);
        setDone(true);
      }}
    >
      {done ? <Check size={14} className="text-ok" /> : <Copy size={14} />}
    </button>
  );
}

/** `onAdded` runs once the site exists, so the page can start a fresh form for next time. */
export function NewSiteForm({ onAdded }: { onAdded?: () => void } = {}) {
  const router = useRouter();
  const add = useAddedDomains((s) => s.add);
  const taken = useAddedDomains((s) => s.items).map((d) => d.host);

  const [d, setD] = useState<NewDomain>({
    host: "",
    access: "tunnel",
    aliases: [],
    // A new site is just the site: nothing is added unless it is picked.
    cert: "none",
    target: "later",
    containers: [],
    placeholder: "soon",
    firewall: "off",
    login: "none",
    hideErrors: false,
  });
  const [rateOn, setRateOn] = useState(false);
  const [hostErr, setHostErr] = useState<string | null>(null);
  const [targetErr, setTargetErr] = useState<string | null>(null);
  const [submitErr, setSubmitErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { domains } = useUiDomains();
  const { data: sys } = useSystem();
  const edgeIps = sys?.config.public_ips ?? [];
  const httpAddr = sys?.config.http;
  const PROXY_ADDR = httpAddr ? (httpAddr.startsWith(":") ? `localhost${httpAddr}` : httpAddr) : PROXY_FALLBACK;
  // Certificate secrets stay in this form only: never in localStorage, never echoed back.
  const [certPem, setCertPem] = useState("");
  const [keyPem, setKeyPem] = useState("");
  const [dnsToken, setDnsToken] = useState("");
  const [certErr, setCertErr] = useState<string | null>(null);
  const set = (p: Partial<NewDomain>) => setD((x) => ({ ...x, ...p }));

  // Targets are registered services (any URL). Docker containers are hidden: lib/features.ts.
  const free = useServices((s) => s.items).filter((s) => s.health !== "down");
  const host = d.host.trim().toLowerCase();
  const kind = addressKind(host);
  const access: AccessKind = d.access ?? "direct";
  const direct = access === "direct";
  // DNS only makes sense for a name reached straight from the internet; a certificate for
  // anything reached directly (an IP or LAN name gets one from Ayana's own CA).
  const needsDns = direct && isNamed(kind);
  const bare = host.replace(/^\*\./, "").replace(/:\d+$/, "");
  const publicName = isNamed(kind) && bare.includes(".") && !/\.(localhost|local|internal|test)$/.test(bare);
  const cert: CertKind = !direct
    ? "none"
    : kind === "wildcard" && (d.cert === "auto" || d.cert === "internal")
      ? "wildcard"
      : d.cert === "wildcard" && kind !== "wildcard" && !publicName
        ? "auto"
        : d.cert;
  const shown = host || "shop.example.com";
  const records = [
    ...edgeIps.map((ip) => ({ type: ip.includes(":") ? "AAAA" : "A", name: shown, value: ip })),
    ...d.aliases.filter((a) => isNamed(addressKind(a))).map((a) => ({ type: "CNAME", name: a, value: shown.replace(/^\*\./, "") })),
  ];
  const ingress = [host || "shop.example.com", ...d.aliases]
    .filter((h) => isNamed(addressKind(h)))
    .map((h) => `  - hostname: ${h}\n    service: http://${PROXY_ADDR}`)
    .join("\n");
  const tunnelYaml = `ingress:\n${ingress}\n  - service: http_status:404`;

  const toggleContainer = (name: string) => {
    const has = d.containers.some((c) => c.name === name);
    const next = has ? d.containers.filter((c) => c.name !== name) : [...d.containers, { name, weight: 0 }];
    // keep weights summing to 100, split evenly
    const even = next.length ? Math.floor(100 / next.length) : 0;
    set({ containers: next.map((c, i) => ({ ...c, weight: i === next.length - 1 ? 100 - even * (next.length - 1) : even })) });
    setTargetErr(null);
  };

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    let bad = false;
    if (!kind) {
      setHostErr("Write a domain, *.wildcard, an IP or host:port, like shop.example.com or 10.0.0.5:8080");
      bad = true;
    } else if (domains.some((x) => x.host === host) || taken.includes(host)) {
      setHostErr(`${host} is already on this edge`);
      bad = true;
    }
    if (d.target === "container" && d.containers.length !== 1) {
      setTargetErr("Pick one service, or choose Decide later");
      bad = true;
    }
    if (d.target === "balance" && d.containers.length < 2) {
      setTargetErr("Pick two or more services or addresses to share the traffic");
      bad = true;
    }
    const url = (d.url ?? "").trim();
    if (d.target === "url" && !urlPattern.test(url)) {
      setTargetErr("Write a URL or host:port, like http://10.0.0.5:8080 or api.internal:8080");
      bad = true;
    }
    if (cert === "wildcard" && !dnsToken.trim()) {
      setCertErr("Paste a Cloudflare API token so Ayana can prove the domain is yours");
      bad = true;
    } else if (cert === "upload" && (!certPem.includes("BEGIN CERTIFICATE") || !/BEGIN (\w+ )?PRIVATE KEY/.test(keyPem))) {
      setCertErr("Paste both the certificate and its private key, as PEM text");
      bad = true;
    }
    if (bad) {
      document.querySelector<HTMLElement>("[aria-invalid='true']")?.focus();
      return;
    }
    if (apiEnabled) {
      void createOnEdge(url);
      return;
    }
    add({
      ...d,
      host,
      access,
      cert,
      url: d.target === "url" ? (/^https?:\/\//i.test(url) ? url : `http://${url}`) : undefined,
      rateLimit: rateOn ? (d.rateLimit ?? 100) : undefined,
    });
    router.push("/sites");
    onAdded?.();
  };

  /** The route graph for what the form says: nothing yet, one target, or a weighted split. */
  const buildRoutes = (url: string): { nodes: ApiNode[]; edges: ApiEdge[] } => {
    const nodes: ApiNode[] = [{ id: "router", kind: "router", x: 0, y: 0 }];
    const edges: ApiEdge[] = [];
    const upstream = (name: string, id: string, x: number, y: number): ApiNode => {
      const s = free.find((f) => f.name === name);
      return s
        ? { id, kind: "upstream", service_id: s.id, drain_timeout_sec: 30, x, y }
        : { id, kind: "upstream", address: /^https?:\/\//i.test(name) ? name : `http://${name}`, drain_timeout_sec: 30, x, y };
    };
    if (d.target === "url") {
      nodes.push(upstream(url, "up-0", 250, 0));
      edges.push({ id: "e-0", from: "router", to: "up-0" });
    } else if (d.target === "container" && d.containers[0]) {
      nodes.push(upstream(d.containers[0].name, "up-0", 250, 0));
      edges.push({ id: "e-0", from: "router", to: "up-0" });
    } else if (d.target === "balance") {
      const mid = ((d.containers.length - 1) * 110) / 2;
      nodes.push({ id: "split", kind: "splitter", x: 250, y: mid });
      edges.push({ id: "e-split", from: "router", to: "split" });
      d.containers.forEach((c, i) => {
        nodes.push(upstream(c.name, `up-${i}`, 490, i * 110));
        edges.push({ id: `e-${i}`, from: "split", to: `up-${i}`, weight: c.weight });
      });
      nodes[0].y = mid;
    }
    return { nodes, edges };
  };

  const createOnEdge = async (url: string) => {
    setSubmitErr(null);
    setBusy(true);
    const rps = d.rateLimit ?? 100;
    const body = {
      host,
      access,
      aliases: d.aliases,
      cert:
        cert === "upload"
          ? { mode: cert, cert_pem: certPem.trim(), key_pem: keyPem.trim() }
          : cert === "wildcard"
            ? { mode: cert, dns_provider: "cloudflare", dns_token: dnsToken.trim() }
            : { mode: cert },
      placeholder: { kind: d.placeholder, url: d.placeholder === "redirect" ? d.redirect : undefined },
      routes: buildRoutes(url),
      pipeline: {
        waf: { enabled: d.firewall !== "off", mode: d.firewall === "block" ? "prevention" : "detection", ruleset: "owasp-crs-v4", paranoia: 1, anomaly_threshold: 5, exclusions: [] },
        rate_limit: { enabled: rateOn, rps, burst: rps * 2, key: "ip", status: 429 },
        // A password wall needs people first, so it starts off; API keys can be made right after.
        auth: { enabled: d.login === "api_key", kind: d.login === "none" ? undefined : d.login },
        sanitizer: { enabled: d.hideErrors, mask_pii: true, mask_cards: true, mask_tokens: true },
      },
      response_sanitizer: d.hideErrors
        ? [{ id: "san_default", match_status: [500, 502, 503, 504], match_content_type: "application/json", action: "allowlist", allow_keys: ["status", "error", "error_code", "ray_id"] }]
        : [],
    };
    try {
      const created = await api.post<ApiDomain>("/v1/domains", body);
      await useEdgeData.getState().refresh();
      router.push(`/sites/${created.id}`);
      onAdded?.();
    } catch (e) {
      const err = e as ApiError;
      setSubmitErr(err.problems?.length ? err.problems.map((p) => `${p.path}: ${p.message}`).join(" · ") : err.message);
      setBusy(false);
    }
  };

  const targetSummary =
    d.target === "later"
      ? d.placeholder === "soon"
        ? "Shows a coming-soon page"
        : d.placeholder === "404"
          ? "Answers 404"
          : `Redirects to ${d.redirect || "…"}`
      : d.target === "url"
        ? d.url || "A URL"
        : d.containers.map((c) => (d.target === "balance" ? `${c.name} ${c.weight}%` : c.name)).join(" · ") || "Pick a service";

  let n = 0;

  return (
    <form onSubmit={submit} noValidate className="page max-w-[1320px]">
      <Link href="/sites" className="link inline-flex items-center gap-1.5 text-[13.5px] text-muted">
        <ArrowLeft size={15} /> Sites
      </Link>
      <h1 className="mt-3 text-h1">Add a site</h1>
      {submitErr && <p className="mt-4 rounded-xl bg-err-soft px-4 py-3 text-[13.5px] text-err">{submitErr}</p>}

      <div className="mt-8 grid items-start gap-6 xl:grid-cols-[minmax(0,1fr)_320px]">
        <div className="flex flex-col gap-4">
          <Section n={++n} icon={Globe} title="Address" hint="The only thing you must fill in. Everything else can wait.">
            <div className="field">
              <label htmlFor="host">Where visitors find it</label>
              <div className="relative">
                <input
                  id="host"
                  className="input h-11 pr-32 text-[16px]"
                  placeholder="shop.example.com"
                  autoComplete="off"
                  autoFocus
                  value={d.host}
                  aria-invalid={!!hostErr}
                  aria-describedby={hostErr ? "host-err" : "host-kinds"}
                  onChange={(e) => {
                    set({ host: e.target.value });
                    setHostErr(null);
                  }}
                />
                {kind && <span className="absolute top-1/2 right-2 -translate-y-1/2 rounded-md bg-surface-2 px-2 py-1 text-[12px] text-ink-2">{addressWord[kind]}</span>}
              </div>
              {hostErr ? (
                <p id="host-err" className="text-[13px] text-err">
                  {hostErr}
                </p>
              ) : (
                <p id="host-kinds" className="flex flex-wrap gap-1.5 text-[12.5px] text-muted">
                  {["shop.example.com", "*.example.com", "10.0.0.5", "intranet:8080"].map((ex) => (
                    <button key={ex} type="button" onClick={() => set({ host: ex })} className="rounded-md border border-dashed border-line-strong px-2 py-0.5 transition-colors hover:border-ink hover:text-ink">
                      {ex}
                    </button>
                  ))}
                </p>
              )}
            </div>
            <ChipInput
              id="aliases"
              label="Other addresses for the same site (optional)"
              values={d.aliases}
              onChange={(v) => set({ aliases: v })}
              placeholder="www.shop.example.com"
              normalize={(v) => v.trim().toLowerCase()}
              validate={(v) => (addressKind(v) ? null : "Write a domain, an IP or host:port")}
              suggestions={kind === "domain" ? [`www.${host}`] : undefined}
            />
          </Section>

          <Section n={++n} icon={Waypoints} title="How traffic reaches Ayana" hint="Ayana reads the real visitor, scheme and address from whatever is in front of it.">
            <AccessPicker
              value={access}
              onChange={(v) => set({ access: v })}
            />

            {access === "tunnel" && (
              <div className="flex flex-col gap-3">
                <div>
                  <div className="mb-2 flex items-center justify-between">
                    <span className="field-label">Point the tunnel at Ayana</span>
                    <CopyLine value={tunnelYaml} label="tunnel config" />
                  </div>
                  <pre className="code">{tunnelYaml}</pre>
                </div>
                <ul className="grid gap-2 text-[13px] sm:grid-cols-3">
                  {[
                    ["Real visitor IP", "From CF-Connecting-IP"],
                    ["HTTPS", "The tunnel does it"],
                    ["Your address kept", "Leave httpHostHeader unset"],
                  ].map(([k, v]) => (
                    <li key={k} className="rounded-lg bg-bg px-3 py-2.5">
                      <span className="block font-medium">{k}</span>
                      <span className="block text-[12.5px] text-muted">{v}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {access === "direct" &&
              (needsDns ? (
                <div>
                  <p className="field-label mb-2">Point your DNS here</p>
                  {sys && edgeIps.length === 0 && (
                    <p className="mb-2 text-[13px] text-warn">
                      This edge found no public address on its machine (it is behind NAT or a router). Point an A record at your router’s public IP and forward ports 80 and 443 here, or start ayana with -public-ip so this form can show it.
                    </p>
                  )}
                  <ul className="flex flex-col gap-1.5">
                    {records.map((r) => (
                      <li key={r.type + r.name + r.value} className="grid grid-cols-[64px_minmax(0,1fr)_minmax(0,1fr)_36px] items-center gap-3 rounded-lg bg-bg px-3 py-2 text-[13px]">
                        <span className="font-medium">{r.type}</span>
                        <span className="truncate">{r.name}</span>
                        <span className="truncate font-mono text-[12.5px]">{r.value}</span>
                        <CopyLine value={r.value} />
                      </li>
                    ))}
                  </ul>
                  <DnsCheck host={host} />
                </div>
              ) : (
                <p className="rounded-lg bg-bg px-3 py-2.5 text-[13px] text-muted">Visitors use the address as written, so there is no DNS to set up.</p>
              ))}

            {access === "local" && (
              <p className="rounded-lg bg-bg px-3 py-2.5 text-[13px] text-muted">Machines on this network reach Ayana at {PROXY_ADDR}. No DNS or certificate needed.</p>
            )}
          </Section>

          {direct && (
            <Section n={++n} icon={Lock} title="Certificate" hint="Optional. Picking one adds the HTTPS step; Ayana renews the certificate before it runs out.">
              <Choice<CertKind>
                value={cert}
                onChange={(v) => {
                  set({ cert: v });
                  setCertErr(null);
                }}
                options={[
                  { value: "none" as CertKind, label: "No HTTPS", hint: "Add it later" },
                  ...(kind === "wildcard" ? [] : [{ value: "auto" as CertKind, label: "Automatic", hint: publicName || !kind ? "Let’s Encrypt" : "Ayana’s own CA" }]),
                  ...(kind === "wildcard" || !publicName ? [] : [{ value: "internal" as CertKind, label: "Ayana’s CA", hint: "For testing" }]),
                  ...(publicName ? [{ value: "wildcard" as CertKind, label: "Wildcard", hint: "Cloudflare DNS" }] : []),
                  { value: "upload", label: "My own", hint: "Paste PEM files" },
                ]}
              />
              {cert === "auto" && kind && !publicName && (
                <p className="rounded-lg bg-bg px-3 py-2.5 text-[13px] text-muted">Public CAs can’t sign {kind === "ip" ? "an IP address" : "a private name"}, so Ayana signs it with its own CA. Download that CA from the site’s Security tab to trust it on your devices.</p>
              )}
              {cert === "wildcard" && (
                <div className="field">
                  <label htmlFor="dns-token">Cloudflare API token</label>
                  <input
                    id="dns-token"
                    className="input"
                    type="password"
                    autoComplete="off"
                    placeholder="Zone · DNS · Edit for this domain"
                    value={dnsToken}
                    aria-invalid={!!certErr && !dnsToken}
                    onChange={(e) => {
                      setDnsToken(e.target.value);
                      setCertErr(null);
                    }}
                  />
                  <p className="text-[12.5px] text-muted">Ayana adds a TXT record to prove the domain is yours. The token is stored on the edge and never shown again.</p>
                </div>
              )}
              {cert === "upload" && (
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="field">
                    <label htmlFor="cert-pem">Certificate (PEM)</label>
                    <textarea
                      id="cert-pem"
                      rows={5}
                      className="input h-auto resize-none py-2 font-mono text-[12px]"
                      placeholder="-----BEGIN CERTIFICATE-----"
                      value={certPem}
                      onChange={(e) => {
                        setCertPem(e.target.value);
                        setCertErr(null);
                      }}
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="key-pem">Private key (PEM)</label>
                    <textarea
                      id="key-pem"
                      rows={5}
                      className="input h-auto resize-none py-2 font-mono text-[12px]"
                      placeholder="-----BEGIN PRIVATE KEY-----"
                      value={keyPem}
                      onChange={(e) => {
                        setKeyPem(e.target.value);
                        setCertErr(null);
                      }}
                    />
                  </div>
                </div>
              )}
              {certErr && <p className="text-[13px] text-err">{certErr}</p>}
            </Section>
          )}

          <Section n={++n} icon={Route} title="Where traffic goes" hint="Optional. Add the site now and route it when your service is ready.">
            <Choice<TargetKind>
              value={d.target}
              onChange={(v) => {
                set({ target: v, containers: v === "container" ? d.containers.slice(0, 1) : d.containers });
                setTargetErr(null);
              }}
              options={[
                { value: "later", label: "Decide later" },
                { value: "container", label: "A service", hint: "One you registered" },
                { value: "url", label: "A new address", hint: "Any URL or host:port" },
                { value: "balance", label: "Several", hint: "Split the traffic" },
              ]}
            />

            {d.target === "later" && (
              <>
                <Choice
                  label="Until then, visitors see"
                  value={d.placeholder}
                  onChange={(v) => set({ placeholder: v })}
                  options={[
                    { value: "soon", label: "Coming soon page" },
                    { value: "404", label: "Not found" },
                    { value: "redirect", label: "A redirect" },
                  ]}
                />
                {d.placeholder === "redirect" && (
                  <div className="field">
                    <label htmlFor="redirect">Send them to</label>
                    <input id="redirect" type="url" className="input" placeholder="https://example.com" value={d.redirect ?? ""} onChange={(e) => set({ redirect: e.target.value })} />
                  </div>
                )}
              </>
            )}

            {(d.target === "container" || d.target === "balance") && (
              <div className="field">
                <span className="field-label">{d.target === "container" ? "Pick one service" : "Pick two or more services or addresses; traffic is split between them"}</span>
                {d.target === "balance" && (
                  <ChipInput
                    id="balance-addr"
                    label="Addresses"
                    values={d.containers.filter((c) => c.name.includes("://")).map((c) => c.name)}
                    onChange={(urls) => {
                      const kept = d.containers.filter((c) => !c.name.includes("://"));
                      const next = [...kept, ...urls.map((u) => ({ name: u, weight: 0 }))];
                      const even = next.length ? Math.floor(100 / next.length) : 0;
                      set({ containers: next.map((c, i) => ({ ...c, weight: i === next.length - 1 ? 100 - even * (next.length - 1) : even })) });
                      setTargetErr(null);
                    }}
                    placeholder="http://10.0.0.7:8080 and press Enter"
                    normalize={(v) => {
                      const t = v.trim();
                      return t && !/^https?:\/\//i.test(t) ? `http://${t}` : t;
                    }}
                    validate={(v) => (/^https?:\/\/[^\s/]+/.test(v) ? null : "Write a URL or host:port")}
                  />
                )}
                {d.target === "balance" && <span className="field-label pt-2">Services</span>}
                {free.length === 0 && (
                  <p className="text-[13px] text-muted">
                    No services yet.{" "}
                    <Link href="/services/new" className="link text-accent">
                      Add one
                    </Link>{" "}
                    or use an address instead.
                  </p>
                )}
                <ul className="grid gap-2 sm:grid-cols-2">
                  {free.map((c) => {
                    const picked = d.containers.find((x) => x.name === c.name);
                    return (
                      <li key={c.id}>
                        <button
                          type="button"
                          aria-pressed={!!picked}
                          onClick={() => (d.target === "container" ? (set({ containers: [{ name: c.name, weight: 100 }] }), setTargetErr(null)) : toggleContainer(c.name))}
                          className={cn(
                            "flex w-full items-center justify-between gap-3 rounded-lg border px-3 py-2.5 text-left transition-colors",
                            picked ? "border-ink bg-bg" : "border-line-strong hover:border-ink/40",
                          )}
                        >
                          <span className="min-w-0">
                            <span className="block truncate font-medium">{c.name}</span>
                            <span className="block truncate text-[12.5px] text-muted">
                              {c.url.replace(/^https?:\/\//, "")} · {usedBy(c).length ? `used by ${usedBy(c).length}` : "unused"}
                            </span>
                          </span>
                          {picked && <Check size={16} />}
                        </button>
                      </li>
                    );
                  })}
                </ul>
                {d.target === "balance" && d.containers.length > 1 && (
                  <div className="mt-2 flex flex-col gap-3">
                    {d.containers.map((c, i) => (
                      <div key={c.name} className="grid grid-cols-[120px_1fr_48px] items-center gap-3">
                        <label htmlFor={`w-${c.name}`} className="truncate text-[13.5px]">
                          {c.name}
                        </label>
                        <input
                          id={`w-${c.name}`}
                          type="range"
                          className="range"
                          min={0}
                          max={100}
                          step={5}
                          value={c.weight}
                          onChange={(e) => {
                            const w = Number(e.target.value);
                            const others = d.containers.filter((_, j) => j !== i);
                            const rest = 100 - w;
                            const each = Math.floor(rest / others.length);
                            let left = rest;
                            set({
                              containers: d.containers.map((x, j) => {
                                if (j === i) return { ...x, weight: w };
                                const k = others.indexOf(x);
                                const v = k === others.length - 1 ? left : each;
                                left -= v;
                                return { ...x, weight: v };
                              }),
                            });
                          }}
                        />
                        <span className="num text-right text-[13.5px] font-medium">{c.weight}%</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {d.target === "url" && (
              <div className="field">
                <label htmlFor="target-url">Address of the service</label>
                <input
                  id="target-url"
                  className="input bg-bg"
                  placeholder="http://10.0.0.5:8080, api.internal:8080 or https://backend.example.com"
                  value={d.url ?? ""}
                  aria-invalid={!!targetErr}
                  onChange={(e) => {
                    set({ url: e.target.value });
                    setTargetErr(null);
                  }}
                />
              </div>
            )}
            {targetErr && <p className="text-[13px] text-err">{targetErr}</p>}
          </Section>

          <Section n={++n} icon={Shield} title="Protection" hint="Optional. Nothing is added unless you pick it; each choice becomes a step on the map.">
            <Choice
              label="Firewall"
              value={d.firewall}
              onChange={(v) => set({ firewall: v })}
              options={[
                { value: "off", label: "Off" },
                { value: "watch", label: "Watch", hint: "Log only" },
                { value: "block", label: "Block", hint: "Answer 403" },
              ]}
            />
            <ToggleRow label="Rate limit" hint="Slow down visitors that send too much. Counted per real visitor, even through a tunnel." checked={rateOn} onChange={setRateOn} />
            {rateOn && (
              <div className="field max-w-[220px]">
                <label htmlFor="rate">Requests a second per visitor</label>
                <input id="rate" className="input num" inputMode="numeric" value={d.rateLimit ?? 100} onChange={(e) => set({ rateLimit: Number(e.target.value) || 0 })} />
              </div>
            )}
            <Choice
              label="Login wall"
              value={d.login}
              onChange={(v) => set({ login: v })}
              options={[
                { value: "none", label: "Open to all" },
                { value: "basic", label: "Password" },
                { value: "api_key", label: "API key" },
              ]}
            />
            <ToggleRow label="Hide error details" hint="Stack traces and database errors never reach visitors." checked={d.hideErrors} onChange={(v) => set({ hideErrors: v })} />
          </Section>
        </div>

        {/* Summary */}
        <aside className="tile sticky top-[calc(var(--topbar)+24px)] flex flex-col gap-5 bg-ink text-white">
          <h2 className="text-[15px] font-medium text-white/70">You are adding</h2>
          <p className="display text-[22px] break-all">{host || "your site"}</p>
          <dl className="flex flex-col gap-3 text-[13.5px]">
            {[
              ["Address", kind ? addressWord[kind] : "—"],
              ["Also answers", d.aliases.join(", ") || "Nothing else"],
              ["Reached", { tunnel: "Through a tunnel", direct: "From the internet", local: "On this network" }[access]],
              ...(direct
                ? [["Certificate", { auto: publicName || !kind ? "Let’s Encrypt" : "Ayana’s own CA", internal: "Ayana’s own CA", wildcard: "Wildcard via Cloudflare", upload: "Your own", none: "No HTTPS" }[cert]]]
                : []),
              ["Traffic", targetSummary],
              ["Firewall", { off: "Off", watch: "Watching", block: "Blocking" }[d.firewall]],
              ["Rate limit", rateOn ? `${d.rateLimit ?? 100} a second` : "Off"],
              ["Login", { none: "Open", basic: "Password", api_key: "API key" }[d.login]],
            ].map(([k, v]) => (
              <div key={k} className="grid grid-cols-[100px_minmax(0,1fr)] gap-3">
                <dt className="text-white/55">{k}</dt>
                <dd className="break-words">{v}</dd>
              </div>
            ))}
          </dl>
          <button type="submit" disabled={busy} aria-busy={busy} className="btn h-11 bg-white text-ink hover:bg-white/90">
            {busy ? "Adding…" : "Add site"}
          </button>
          <Link href="/sites" className="text-center text-[13.5px] text-white/60 transition-colors hover:text-white">
            Cancel
          </Link>
        </aside>
      </div>
    </form>
  );
}
