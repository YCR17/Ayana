"use client";

import { useState } from "react";
import { Check, Loader2, PlugZap, TriangleAlert, X } from "lucide-react";
import type { Service } from "@/lib/types";
import { api, apiEnabled, type ApiError } from "@/lib/api";
import { normalizeUrl, urlPattern } from "@/lib/services-store";
import { ChipInput, ToggleRow } from "@/components/ui/form-bits";

export type ServiceDraft = Omit<Service, "id" | "health" | "p95_ms" | "rps" | "series">;

export const emptyService: ServiceDraft = {
  name: "",
  url: "",
  health_path: "/healthz",
  health_tcp: false,
  interval_s: 10,
  timeout_s: 3,
  skip_tls_verify: false,
  host_header: "",
  tags: [],
  notes: "",
};

export function validateService(d: ServiceDraft, taken: string[]): Record<string, string> {
  const e: Record<string, string> = {};
  if (!/^[a-z0-9][a-z0-9-_.]{1,40}$/i.test(d.name)) e.name = "Use 2 to 40 letters, digits, dashes or dots";
  else if (taken.includes(d.name)) e.name = `${d.name} already exists`;
  if (!urlPattern.test(d.url.trim())) e.url = "Write a URL or host:port, like http://10.0.0.5:8080 or wss://10.0.0.5:8080";
  if (!d.health_tcp && !d.health_path.startsWith("/")) e.health_path = "Paths start with /";
  if (d.interval_s < 1 || d.interval_s > 300) e.interval_s = "From 1 to 300 seconds";
  if (d.timeout_s < 1 || d.timeout_s >= d.interval_s) e.timeout_s = "At least 1 s, and shorter than the interval";
  return e;
}

type Props = { d: ServiceDraft; set: (p: Partial<ServiceDraft>) => void; errors: Record<string, string>; bg?: string };

function Field({ id, label, d, set, errors, bg = "bg-bg", ...props }: Props & { id: keyof ServiceDraft; label: string } & React.InputHTMLAttributes<HTMLInputElement>) {
  return (
    <div className="field">
      <label htmlFor={`svc-${id}`}>{label}</label>
      <input
        id={`svc-${id}`}
        className={`input ${bg}`}
        aria-invalid={!!errors[id]}
        aria-describedby={errors[id] ? `svc-${id}-err` : undefined}
        value={String(d[id] ?? "")}
        onChange={(e) => set({ [id]: props.inputMode === "numeric" ? Number(e.target.value) || 0 : e.target.value } as Partial<ServiceDraft>)}
        {...props}
      />
      {errors[id] && (
        <p id={`svc-${id}-err`} className="text-[13px] text-err">
          {errors[id]}
        </p>
      )}
    </div>
  );
}

/** `self`: the address leads back to this Ayana edge (it answered the probe with 508). */
type Probe = { ok: boolean; status: number; ms: number; error?: string; self?: boolean; tcp?: boolean };

/** What a failed connection means, in words; the raw error stays underneath. */
function why(err: string, timeout: number): string {
  const e = err.toLowerCase();
  if (e.includes("refused")) return "Nothing is listening at that address and port";
  if (e.includes("no such host") || e.includes("lookup")) return "That name does not resolve to an address";
  if (e.includes("deadline") || e.includes("timeout") || e.includes("timed out")) return `No answer within ${timeout} s`;
  if (e.includes("certificate") || e.includes("x509")) return "Its HTTPS certificate is not trusted; turn on self-signed certificates below if it is yours";
  if (e.includes("unreachable") || e.includes("no route")) return "The network can’t reach that address";
  if (e.includes("malformed http") || e.includes("server gave http response to https")) return "It answers, but not over the protocol in the address (http vs https)";
  if (e === "eof" || e.endsWith(": eof")) return "It is there, but closed the connection without answering plain HTTP. A WebSocket-only port does that: check the port only, under Health check";
  return "The connection failed";
}

/** Asks the edge to call the address now; nothing is faked. Without the edge there is nothing to call from. */
function TestConnection({ d }: { d: ServiceDraft }) {
  const [state, setState] = useState<"idle" | "busy" | "done">("idle");
  const [res, setRes] = useState<Probe | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const target = `${normalizeUrl(d.url).replace(/\/$/, "")}${d.health_path || "/"}`;

  const run = async () => {
    setState("busy");
    setRes(null);
    setErr(null);
    try {
      const r = await api.post<Probe>("/v1/services/test", {
        url: normalizeUrl(d.url),
        health_path: d.health_path || "/",
        health_tcp: !!d.health_tcp,
        timeout_s: d.timeout_s || 3,
        skip_tls_verify: d.skip_tls_verify,
      });
      setRes(r);
    } catch (e) {
      setErr((e as ApiError).message);
    } finally {
      setState("done");
    }
  };

  if (!apiEnabled) return <p className="text-[13px] text-muted">Testing needs the engine; this dashboard is running on sample data.</p>;

  return (
    <div className="flex flex-col gap-2">
      <div>
        <button type="button" className="btn btn--secondary btn--sm" disabled={!urlPattern.test(d.url.trim()) || state === "busy"} onClick={() => void run()}>
          {state === "busy" ? <Loader2 size={14} className="animate-spin" /> : <PlugZap size={14} />} Test connection
        </button>
      </div>
      {state === "done" && err && <p className="text-[13px] text-err">{err}</p>}
      {state === "done" && res && res.ok && (
        <p className="flex items-center gap-1.5 text-[13px] text-ok">
          <Check size={14} /> {res.tcp ? `The port accepted a connection in ${res.ms} ms` : `${target} answered ${res.status} in ${res.ms} ms`}
        </p>
      )}
      {state === "done" && res?.self && (
        <p className="flex items-start gap-1.5 text-[13px] text-err">
          <X size={14} className="mt-0.5 shrink-0" />
          <span>That address is this Ayana edge itself. A site sent there would go round in a loop; use the address of the app behind it instead.</span>
        </p>
      )}
      {state === "done" && res && !res.ok && !res.self && res.status > 0 && (
        <p className="flex items-start gap-1.5 text-[13px] text-warn">
          <TriangleAlert size={14} className="mt-0.5 shrink-0" />
          <span>
            Reachable, but {target} answered {res.status}. Check the health path.
          </span>
        </p>
      )}
      {state === "done" && res && !res.ok && res.status === 0 && (
        <div className="flex items-start gap-1.5 text-[13px] text-err">
          <X size={14} className="mt-0.5 shrink-0" />
          <span>
            {why(res.error ?? "", d.timeout_s || 3)}.
            {res.error && <span className="mt-0.5 block font-mono text-[11.5px] break-all text-muted">{res.error}</span>}
          </span>
        </div>
      )}
    </div>
  );
}

export function BasicFields(p: Props) {
  return (
    <>
      <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.6fr)]">
        <Field {...p} id="name" label="Name" placeholder="backend-abc" autoComplete="off" />
        <Field {...p} id="url" label="Address" placeholder="http://10.0.0.5:8080, wss://… or api.internal:8080" autoComplete="off" />
      </div>
      <TestConnection d={p.d} />
    </>
  );
}

export function HealthFields(p: Props) {
  return (
    <div className="flex flex-col gap-4">
      <ToggleRow label="Check the port only" hint="For WebSocket-only ports and other services that do not answer plain HTTP." checked={!!p.d.health_tcp} onChange={(v) => p.set({ health_tcp: v })} />
      <div className={`grid gap-4 ${p.d.health_tcp ? "sm:grid-cols-2" : "sm:grid-cols-3"}`}>
        {!p.d.health_tcp && <Field {...p} id="health_path" label="Path" placeholder="/healthz" />}
        <Field {...p} id="interval_s" label="Every (seconds)" inputMode="numeric" />
        <Field {...p} id="timeout_s" label="Give up after (seconds)" inputMode="numeric" />
      </div>
    </div>
  );
}

export function ConnectionFields(p: Props) {
  return (
    <>
      <Field {...p} id="host_header" label="Host header sent to it (optional)" placeholder="Leave empty to pass the visitor’s" />
      {p.d.url.trim().startsWith("https://") ? (
        <ToggleRow label="Accept self-signed certificates" hint="Only for services you control." checked={p.d.skip_tls_verify} onChange={(v) => p.set({ skip_tls_verify: v })} />
      ) : (
        <p className="text-[13px] text-muted">Using https:// adds a certificate option here.</p>
      )}
    </>
  );
}

export function MetaFields({ d, set, bg = "bg-bg" }: Props) {
  return (
    <>
      <ChipInput id="svc-tags" label="Tags (optional)" values={d.tags} onChange={(v) => set({ tags: v })} placeholder="vm, api, legacy" normalize={(v) => v.trim().toLowerCase()} suggestions={["vm", "docker", "external", "api"]} />
      <div className="field">
        <label htmlFor="svc-notes">Notes (optional)</label>
        <textarea id="svc-notes" rows={2} className={`input h-auto resize-none py-2 ${bg}`} value={d.notes ?? ""} onChange={(e) => set({ notes: e.target.value })} placeholder="Where it runs, who owns it" />
      </div>
    </>
  );
}

/** All fields in one column, for the edit drawer. */
export function ServiceFields(p: Props) {
  return (
    <div className="flex flex-col gap-6">
      <BasicFields {...p} />
      <div className="flex flex-col gap-4">
        <p className="text-[15px] font-medium">Health check</p>
        <HealthFields {...p} />
      </div>
      <div className="flex flex-col gap-4">
        <p className="text-[15px] font-medium">Connection</p>
        <ConnectionFields {...p} />
      </div>
      <MetaFields {...p} />
    </div>
  );
}
