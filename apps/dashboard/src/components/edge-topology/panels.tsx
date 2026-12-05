"use client";

import { useEffect, useRef, useState } from "react";
import { Braces, Copy, CornerUpRight, Database, EyeOff, Filter, Gauge, Globe, KeyRound, Lock, ShieldCheck, Split, Trash2, Unplug, Zap, type LucideIcon } from "lucide-react";
import type { ApiDomain, ApiEdge, ApiNode, ApiPipeline, ApiService } from "@/lib/api-types";
import { toApiPipeline, toUiDomain } from "@/lib/adapt";
import { cn } from "@/lib/format";
import { Choice, ToggleRow } from "@/components/ui/form-bits";
import { createEditorStore, EditorContext } from "@/components/topology/store";
import { SlotPanel } from "@/components/topology/slot-panel";
import type { StepKind } from "./model";

export type Slot = "tls" | "rate_limit" | "geo_ip" | "waf" | "auth" | "cache" | "sanitizer";

export const checkList: { slot: Slot; icon: LucideIcon; word: string }[] = [
  { slot: "tls", icon: Lock, word: "HTTPS" },
  { slot: "rate_limit", icon: Gauge, word: "Rate limit" },
  { slot: "geo_ip", icon: Globe, word: "Countries" },
  { slot: "waf", icon: ShieldCheck, word: "Firewall" },
  { slot: "auth", icon: KeyRound, word: "Login" },
  { slot: "cache", icon: Database, word: "Cache" },
  { slot: "sanitizer", icon: EyeOff, word: "Clean errors" },
];

export const stepList: { kind: StepKind; icon: LucideIcon; word: string }[] = [
  { kind: "splitter", icon: Split, word: "Split" },
  { kind: "match", icon: Filter, word: "Header match" },
  { kind: "mirror", icon: Copy, word: "Shadow copy" },
  { kind: "chaos", icon: Zap, word: "Fault" },
  { kind: "mock", icon: Braces, word: "Fixed response" },
  { kind: "redirect", icon: CornerUpRight, word: "Redirect" },
  // Local tunnels are not steps: they are shared targets, picked or made from the tunnel list.
];

const isOn = (site: ApiDomain, slot: Slot) => (slot === "tls" ? site.cert?.mode !== "none" : !!site.pipeline?.[slot]?.enabled);

/** The site's six checks as tiles: dark when on. Each opens its settings. */
export function CheckGrid({ site, onCheck }: { site: ApiDomain; onCheck: (slot: Slot) => void }) {
  return (
    <div className="grid grid-cols-3 gap-1.5">
      {checkList.map((c) => {
        const on = isOn(site, c.slot);
        return (
          <button
            key={c.slot}
            type="button"
            onClick={() => onCheck(c.slot)}
            className={cn(
              "flex flex-col items-start gap-2 rounded-xl p-2.5 text-left transition-[background-color,transform] duration-150 hover:-translate-y-px",
              on ? "bg-ink text-white" : "bg-surface text-ink-2 hover:bg-surface-2",
            )}
          >
            <c.icon size={15} strokeWidth={1.7} className={on ? "" : "text-faint"} />
            <span className="text-[12.5px] leading-tight font-medium">{c.word}</span>
          </button>
        );
      })}
    </div>
  );
}

export function StepGrid({ onAdd }: { onAdd: (kind: StepKind) => void }) {
  return (
    <div className="grid grid-cols-2 gap-1.5">
      {stepList.map((s) => (
        <button
          key={s.kind}
          type="button"
          onClick={() => onAdd(s.kind)}
          className="flex items-center gap-2 rounded-lg border border-dashed border-line-strong px-2.5 py-2 text-left text-[13px] transition-colors hover:border-ink hover:bg-surface"
        >
          <s.icon size={14} strokeWidth={1.7} className="text-muted" />
          {s.word}
        </button>
      ))}
    </div>
  );
}

/* ---------------- one route step ---------------- */

const strip = (u?: string) => (u ?? "").replace(/^https?:\/\//, "");

export function nodeName(site: ApiDomain, id: string, services: ApiService[]): string {
  const n = site.routes.nodes.find((x) => x.id === id);
  if (!n) return id;
  switch (n.kind) {
    case "router":
      return site.host;
    case "upstream":
      return n.service_id ? (services.find((s) => s.id === n.service_id)?.name ?? n.service_id) : strip(n.address).split("/")[0];
    case "splitter":
      return "Split";
    case "match":
      return `If ${n.header}: ${n.value}`;
    case "mirror":
      return `Copy ${n.sample_rate_pct ?? 0}%`;
    case "chaos":
      return "Fault";
    case "mock":
      return `Fixed ${n.mock_status ?? 200}`;
    case "redirect":
      return `Redirect ${n.redirect_code ?? 301}`;
    case "tunnel":
      return "Local tunnel";
  }
}

const stepTitle: Record<string, string> = {
  splitter: "Traffic split",
  match: "Header match",
  mirror: "Shadow copy",
  chaos: "Fault",
  mock: "Fixed response",
  redirect: "Redirect",
  tunnel: "Local tunnel",
};

/** A text or number field that commits when it loses focus or on Enter. */
function Field({ id, label, value, onCommit, type = "text", unit, readOnly }: { id: string; label: string; value: string | number; onCommit: (v: string) => void; type?: string; unit?: string; readOnly?: boolean }) {
  const [v, setV] = useState(String(value ?? ""));
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <div className="flex items-center gap-2">
        <input
          id={id}
          type={type}
          className="input flex-1"
          value={v}
          readOnly={readOnly}
          inputMode={type === "number" ? "numeric" : undefined}
          onChange={(e) => setV(e.target.value)}
          onBlur={() => v !== String(value ?? "") && onCommit(v)}
          onKeyDown={(e) => e.key === "Enter" && (e.currentTarget as HTMLInputElement).blur()}
        />
        {unit && <span className="text-[13px] text-muted">{unit}</span>}
      </div>
    </div>
  );
}

function Slider({ id, label, value, onCommit, readOnly }: { id: string; label: string; value: number; onCommit: (v: number) => void; readOnly?: boolean }) {
  const [v, setV] = useState(value);
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <div className="flex items-center gap-3">
        <input
          id={id}
          type="range"
          className="range flex-1"
          min={0}
          max={100}
          step={5}
          value={v}
          disabled={readOnly}
          onChange={(e) => setV(Number(e.target.value))}
          onPointerUp={() => v !== value && onCommit(v)}
          onKeyUp={() => v !== value && onCommit(v)}
        />
        <span className="num w-12 text-right font-medium">{v}%</span>
      </div>
    </div>
  );
}

export function StepPanel({
  site,
  node,
  services,
  readOnly,
  onChange,
  onEdgeWeight,
  onRemove,
  onBack,
}: {
  site: ApiDomain;
  node: ApiNode;
  services: ApiService[];
  readOnly: boolean;
  onChange: (patch: Partial<ApiNode>, what: string) => void;
  onEdgeWeight: (edgeId: string, weight: number) => void;
  onRemove: () => void;
  onBack: () => void;
}) {
  const outs = site.routes.edges.filter((e) => e.from === node.id);
  const ins = site.routes.edges.filter((e) => e.to === node.id);
  const num = (s: string, fallback: number) => (Number.isFinite(Number(s)) && s.trim() !== "" ? Number(s) : fallback);
  const f = `step-${node.id}`;

  return (
    <div className="flex flex-col gap-6">
      <div>
        <button type="button" onClick={onBack} className="link text-[12.5px] text-muted">
          ← {site.host}
        </button>
        <p className="label mt-3">Step</p>
        <h2 className="display mt-1 text-[22px]">{stepTitle[node.kind] ?? node.kind}</h2>
        <p className="mt-1 text-[13px] text-muted">
          From {ins.map((e) => nodeName(site, e.from, services)).join(", ") || "nowhere yet"}
        </p>
      </div>

      {node.kind === "splitter" && (
        <div className="flex flex-col gap-4">
          {outs.length === 0 && <p className="text-[13px] text-muted">No branches yet. Drag from the split’s dot to a service.</p>}
          {outs.map((e) => (
            <Slider key={e.id + (e.weight ?? 0)} id={`${f}-${e.id}`} label={nodeName(site, e.to, services)} value={e.weight ?? 0} readOnly={readOnly} onCommit={(w) => onEdgeWeight(e.id, w)} />
          ))}
          {outs.length > 0 && <p className="text-[12.5px] text-muted">The other branches share what is left. Drag from the split to add one.</p>}
        </div>
      )}

      {node.kind === "match" && (
        <>
          <Field id={`${f}-h`} label="Header or cookie" value={node.header ?? ""} readOnly={readOnly} onCommit={(v) => onChange({ header: v.trim() }, `match on ${v.trim()}`)} />
          <Field id={`${f}-v`} label="Equals" value={node.value ?? ""} readOnly={readOnly} onCommit={(v) => onChange({ value: v }, `match value ${v}`)} />
          <p className="text-[12.5px] text-muted">Requests that carry it go to {outs[0] ? nodeName(site, outs[0].to, services) : "nothing yet"}; everyone else takes the everyday route.</p>
        </>
      )}

      {node.kind === "mirror" && (
        <>
          <Slider id={`${f}-r`} label="Copy this share of requests" value={node.sample_rate_pct ?? 0} readOnly={readOnly} onCommit={(v) => onChange({ sample_rate_pct: v }, `copy ${v}%`)} />
          {outs[0] ? (
            <p className="text-[12.5px] text-muted">Copies go to {nodeName(site, outs[0].to, services)}. Visitors never see their answers.</p>
          ) : (
            <p className="text-[12.5px] text-warn">Not copying anywhere yet. Drag from this step’s dot to a service, an address or a local tunnel.</p>
          )}
        </>
      )}

      {node.kind === "chaos" && (
        <>
          <Field id={`${f}-l`} label="Extra delay" type="number" unit="ms" value={node.latency_ms ?? 0} readOnly={readOnly} onCommit={(v) => onChange({ latency_ms: num(v, 0) }, `fault delay ${v} ms`)} />
          <Slider id={`${f}-e`} label="Fail this share of requests" value={node.error_rate_pct ?? 0} readOnly={readOnly} onCommit={(v) => onChange({ error_rate_pct: v }, `fault errors ${v}%`)} />
          <Field id={`${f}-s`} label="Failing answer" type="number" value={node.error_status ?? 503} readOnly={readOnly} onCommit={(v) => onChange({ error_status: num(v, 503) }, `fault status ${v}`)} />
        </>
      )}

      {node.kind === "mock" && (
        <>
          <Field id={`${f}-st`} label="Status" type="number" value={node.mock_status ?? 200} readOnly={readOnly} onCommit={(v) => onChange({ mock_status: num(v, 200) }, `fixed response ${v}`)} />
          <Field id={`${f}-ct`} label="Content type" value={node.mock_content_type ?? "application/json"} readOnly={readOnly} onCommit={(v) => onChange({ mock_content_type: v }, "fixed response type")} />
          <BodyField id={`${f}-b`} value={node.mock_body ?? ""} readOnly={readOnly} onCommit={(v) => onChange({ mock_body: v }, "fixed response body")} />
        </>
      )}

      {node.kind === "redirect" && (
        <>
          <Field id={`${f}-u`} label="Send visitors to" value={node.redirect_url ?? ""} readOnly={readOnly} onCommit={(v) => onChange({ redirect_url: v.trim() }, `redirect to ${v.trim()}`)} />
          <Choice
            label="Kind"
            value={node.redirect_code ?? 301}
            onChange={(v) => !readOnly && onChange({ redirect_code: v }, `redirect ${v}`)}
            options={[
              { value: 301, label: "301", hint: "Moved for good" },
              { value: 302, label: "302", hint: "For now" },
              { value: 307, label: "307", hint: "Keep method" },
              { value: 308, label: "308", hint: "Both" },
            ]}
          />
          <ToggleRow label="Keep the path" hint="/shop/cart → new-site/shop/cart" checked={!!node.keep_path} onChange={(v) => !readOnly && onChange({ keep_path: v }, `redirect keeps path ${v ? "on" : "off"}`)} />
        </>
      )}

      {node.kind === "tunnel" && <TunnelForm site={site} node={node} readOnly={readOnly} onChange={onChange} f={f} />}

      {!readOnly && (
        <button type="button" className="btn btn--danger self-start" onClick={onRemove}>
          <Trash2 size={15} /> Remove step
        </button>
      )}
    </div>
  );
}

/** A local tunnel: what reaches it goes to the app connected with `ayana link`. */
function TunnelForm({ site, node, readOnly, onChange, f }: { site: ApiDomain; node: ApiNode; readOnly: boolean; onChange: (patch: Partial<ApiNode>, what: string) => void; f: string }) {
  const match = site.routes.edges.map((e) => (e.to === node.id ? site.routes.nodes.find((n) => n.id === e.from) : undefined)).find((n) => n?.kind === "match");
  const cmd = `ayana link -edge EDGE_ADDRESS -token YOUR_TOKEN -tunnel ${node.tunnel_id || "tun_dev"} -port 3000`;
  return (
    <>
      <Field id={`${f}-t`} label="Tunnel" value={node.tunnel_id ?? ""} readOnly={readOnly} onCommit={(v) => onChange({ tunnel_id: v.trim() }, `local tunnel ${v.trim()}`)} />
      <div>
        <p className="field-label mb-2">Run this where your app runs</p>
        <pre className="code text-[12px] whitespace-pre-wrap break-all">{cmd}</pre>
      </div>
      <p className="text-[12.5px] text-muted">
        {match ? `Only requests with ${match.header}: ${match.value} go through the tunnel; everyone else keeps the everyday route.` : `${site.host} sends its traffic through this tunnel.`} Until the tunnel connects, those
        requests get 502 tunnel_not_connected.
      </p>
    </>
  );
}

function BodyField({ id, value, onCommit, readOnly }: { id: string; value: string; onCommit: (v: string) => void; readOnly?: boolean }) {
  const [v, setV] = useState(value);
  return (
    <div className="field">
      <label htmlFor={id}>Body</label>
      <textarea id={id} rows={6} readOnly={readOnly} className="input h-auto resize-y py-2 font-mono text-[12.5px]" value={v} onChange={(e) => setV(e.target.value)} onBlur={() => v !== value && onCommit(v)} />
    </div>
  );
}

/* ---------------- one cable inside a site ---------------- */

function Figure({ label, value, tone }: { label: string; value: string; tone?: string }) {
  return (
    <div className="rounded-xl bg-surface px-3 py-2.5">
      <p className={cn("figure text-[18px]", tone)}>{value}</p>
      <p className="text-[12px] text-muted">{label}</p>
    </div>
  );
}

export function CablePanel({
  site,
  edge,
  services,
  readOnly,
  stats,
  onWeight,
  onNodeChange,
  onRemove,
  onBack,
}: {
  site: ApiDomain;
  edge: ApiEdge;
  services: ApiService[];
  readOnly: boolean;
  /** live numbers for this cable, when the edge reports them */
  stats?: { rps: number; p95_ms: number; error_pct: number };
  onWeight: (w: number) => void;
  /** change the step at the far end (a service's breaker and draining are per site) */
  onNodeChange: (nodeId: string, patch: Partial<ApiNode>, what: string) => void;
  onRemove: () => void;
  onBack: () => void;
}) {
  const from = site.routes.nodes.find((n) => n.id === edge.from);
  const to = site.routes.nodes.find((n) => n.id === edge.to);
  const svc = to?.service_id ? services.find((s) => s.id === to.service_id) : undefined;
  const breaker = to?.circuit_breaker;
  const name = to ? nodeName(site, to.id, services) : "";
  return (
    <div className="flex flex-col gap-6">
      <div>
        <button type="button" onClick={onBack} className="link text-[12.5px] text-muted">
          ← {site.host}
        </button>
        <p className="label mt-3">Cable</p>
        <h2 className="display mt-1 text-[20px] leading-snug break-all">
          {nodeName(site, edge.from, services)}
          <span className="text-faint"> → </span>
          {nodeName(site, edge.to, services)}
        </h2>
      </div>
      <div className="grid grid-cols-3 gap-2">
        <Figure label="req/s" value={stats ? stats.rps.toFixed(stats.rps < 10 ? 1 : 0) : "—"} />
        <Figure label="p95" value={stats ? `${Math.round(stats.p95_ms)} ms` : "—"} />
        <Figure label="errors" value={stats ? `${stats.error_pct.toFixed(1)}%` : "—"} tone={stats && stats.error_pct >= 5 ? "text-err" : undefined} />
      </div>
      {from?.kind === "splitter" && <Slider id={`cable-${edge.id}`} label="Share of the split" value={edge.weight ?? 0} readOnly={readOnly} onCommit={onWeight} />}
      {to?.kind === "upstream" && (
        <div className="flex flex-col gap-4 border-t border-line pt-5">
          <p className="text-[14px] font-medium">
            {name} on {site.host}
            {svc?.breaker_open && <span className="ml-2 text-[12.5px] font-normal text-warn">cut off right now</span>}
          </p>
          <ToggleRow
            label="Circuit breaker"
            hint="Stop sending traffic when errors pile up, then let a few requests test it again."
            checked={!!breaker}
            onChange={(v) => !readOnly && onNodeChange(to.id, { circuit_breaker: v ? { error_threshold_pct: 50, cooldown_sec: 15 } : undefined }, `${name} breaker ${v ? "on" : "off"}`)}
          />
          {breaker && (
            <div className="grid grid-cols-2 gap-3">
              <Field
                id={`cb-t-${to.id}`}
                label="Cut off at"
                type="number"
                unit="% errors"
                value={breaker.error_threshold_pct}
                readOnly={readOnly}
                onCommit={(v) => onNodeChange(to.id, { circuit_breaker: { ...breaker, error_threshold_pct: Math.max(1, Math.min(100, Number(v) || 50)) } }, `${name} breaker at ${v}%`)}
              />
              <Field
                id={`cb-c-${to.id}`}
                label="Test again after"
                type="number"
                unit="s"
                value={breaker.cooldown_sec}
                readOnly={readOnly}
                onCommit={(v) => onNodeChange(to.id, { circuit_breaker: { ...breaker, cooldown_sec: Math.max(1, Number(v) || 15) } }, `${name} cooldown ${v} s`)}
              />
            </div>
          )}
          <Field
            id={`drain-${to.id}`}
            label="When this cable moves, let open requests finish for"
            type="number"
            unit="s"
            value={to.drain_timeout_sec ?? 30}
            readOnly={readOnly}
            onCommit={(v) => onNodeChange(to.id, { drain_timeout_sec: Math.max(0, Number(v) || 0) }, `${name} draining ${v} s`)}
          />
        </div>
      )}
      {!readOnly && (
        <button type="button" className="btn btn--danger self-start" onClick={onRemove}>
          <Unplug size={15} /> Remove cable
        </button>
      )}
    </div>
  );
}

/* ---------------- one check, with the same forms as everywhere else ---------------- */

export function CheckPanel({
  site,
  services,
  slot,
  readOnly,
  onChange,
  onClose,
}: {
  site: ApiDomain;
  services: ApiService[];
  slot: Slot;
  readOnly: boolean;
  onChange: (pipeline: ApiPipeline, what: string) => void;
  onClose: () => void;
}) {
  const [store] = useState(() => {
    const s = createEditorStore(toUiDomain(site, services), services);
    s.getState().select({ type: "slot", id: slot });
    return s;
  });
  const change = useRef(onChange);
  const close = useRef(onClose);
  useEffect(() => {
    change.current = onChange;
    close.current = onClose;
  });
  // Each change to the check is staged on the map, applied with everything else.
  useEffect(
    () =>
      store.subscribe((st, prev) => {
        if (st.pipeline !== prev.pipeline) change.current(toApiPipeline(st.pipeline), st.changes.at(-1) ?? "check changed");
        if (st.selection === null && prev.selection !== null) close.current();
      }),
    [store],
  );
  return (
    <EditorContext.Provider value={store}>
      <div className={cn("flex min-h-0 flex-1 flex-col", readOnly && "pointer-events-none opacity-70")}>
        <SlotPanel id={slot} />
      </div>
    </EditorContext.Provider>
  );
}
