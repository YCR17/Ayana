"use client";

import { useEffect, useRef, useState } from "react";
import {
  ArrowLeftRight,
  Braces,
  Clock,
  Construction,
  Copy,
  CornerUpRight,
  Database,
  EyeOff,
  FileCode,
  Filter,
  Flag,
  Gauge,
  Globe,
  Heading,
  Hourglass,
  KeyRound,
  LifeBuoy,
  Lock,
  Network,
  Replace,
  RotateCw,
  Plus,
  Route,
  Scale,
  Search,
  ShieldCheck,
  Split,
  Trash2,
  TriangleAlert,
  Unplug,
  Zap,
  type LucideIcon,
} from "lucide-react";
import type { ApiDomain, ApiEdge, ApiNode, ApiPipeline, ApiService, BodyRule, MatchOn } from "@/lib/api-types";
import { toApiPipeline, toUiDomain } from "@/lib/adapt";
import { cn } from "@/lib/format";
import { Choice, ToggleRow } from "@/components/ui/form-bits";
import { createEditorStore, EditorContext } from "@/components/topology/store";
import { SlotPanel } from "@/components/topology/slot-panel";
import { pathsReaching, previewBodyRules, rewriteMiss, rewritePath, stepChoices, stepFamily, stepLabel, type StepChoice, type StepFamily } from "./model";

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

type StepItem = { choice: StepChoice; icon: LucideIcon; word: string; hint: string };

/** Every step you can add, by what it is for. Local tunnels are not here: they are shared targets. */
export const stepGroups: { title: string; items: StepItem[] }[] = [
  {
    title: "Send some requests elsewhere",
    items: [
      { choice: "match_path", icon: Route, word: "Path", hint: "/api to another service" },
      { choice: "match", icon: Filter, word: "Header", hint: "A header or cookie equals a value" },
      { choice: "match_method", icon: ArrowLeftRight, word: "Method", hint: "Writes to one service, reads to another" },
      { choice: "match_query", icon: Search, word: "Query", hint: "?preview=1 to the new version" },
      { choice: "match_ip", icon: Network, word: "Visitor address", hint: "Your office to the beta" },
      { choice: "match_country", icon: Flag, word: "Country", hint: "Visitors from one country" },
      { choice: "match_schedule", icon: Clock, word: "Time of day", hint: "Office hours, a promo window" },
    ],
  },
  {
    title: "Share the load, stay up",
    items: [
      { choice: "splitter", icon: Split, word: "Split", hint: "Fixed shares: canary, blue-green" },
      { choice: "balance", icon: Scale, word: "Load balance", hint: "Spread over several services" },
      { choice: "failover", icon: LifeBuoy, word: "Failover", hint: "A backup when the main one fails" },
      { choice: "retry", icon: RotateCw, word: "Retry", hint: "Try again, with a time limit" },
      { choice: "mirror", icon: Copy, word: "Shadow copy", hint: "Copy real traffic to a test" },
    ],
  },
  {
    title: "Change the request or answer",
    items: [
      { choice: "rewrite", icon: Replace, word: "Rewrite path", hint: "/api/users becomes /users" },
      { choice: "headers", icon: Heading, word: "Headers", hint: "Set or remove, both ways" },
      { choice: "body_rewrite", icon: FileCode, word: "Rewrite body", hint: "Find and replace in pages, text or regex" },
    ],
  },
  {
    title: "Guard this route",
    items: [
      { choice: "limit", icon: Gauge, word: "Rate limit", hint: "Like 5 a second on /login" },
      { choice: "login", icon: KeyRound, word: "Login", hint: "A password on /admin" },
      { choice: "cache", icon: Database, word: "Cache", hint: "Keep answers for a while" },
      { choice: "waitroom", icon: Hourglass, word: "Waiting room", hint: "At most N at once" },
      { choice: "maintenance", icon: Construction, word: "Maintenance", hint: "A page, you still get in" },
    ],
  },
  {
    title: "Answer from the edge",
    items: [
      { choice: "mock", icon: Braces, word: "Fixed response", hint: "A JSON or text answer" },
      { choice: "redirect", icon: CornerUpRight, word: "Redirect", hint: "Send visitors to a URL" },
      { choice: "chaos", icon: Zap, word: "Fault", hint: "Add delay or errors to test" },
    ],
  },
];
export const stepList: StepItem[] = stepGroups.flatMap((g) => g.items);

/** Each step kind's icon, for the map and the panels. */
export const stepIcon: Record<string, LucideIcon> = {
  splitter: Split,
  mirror: Copy,
  chaos: Zap,
  mock: Braces,
  redirect: CornerUpRight,
  rewrite: Replace,
  headers: Heading,
  body_rewrite: FileCode,
  failover: LifeBuoy,
  balance: Scale,
  retry: RotateCw,
  limit: Gauge,
  login: KeyRound,
  cache: Database,
  maintenance: Construction,
  waitroom: Hourglass,
};
/** A family's colours: the icon tile, and its name in the key. */
export const familyTone: Record<StepFamily, { tile: string; dot: string; word: string }> = {
  route: { tile: "bg-accent-soft text-accent", dot: "bg-accent", word: "Route" },
  share: { tile: "bg-ok-soft text-ok", dot: "bg-ok", word: "Share" },
  change: { tile: "bg-warn-soft text-warn", dot: "bg-warn", word: "Change" },
  guard: { tile: "bg-ink text-white", dot: "bg-ink", word: "Guard" },
  fault: { tile: "bg-err-soft text-err", dot: "bg-err", word: "Fault" },
  answer: { tile: "bg-surface-2 text-ink-2", dot: "bg-faint", word: "Answer" },
};
const choiceFamily = (c: StepChoice) => stepFamily(stepChoices[c].kind);

export const matchIcon: Record<string, LucideIcon> = { header: Filter, path: Route, method: ArrowLeftRight, query: Search, ip: Network, country: Flag, schedule: Clock };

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

/** Every step, grouped. compact: icon and name only (the hint shows on hover), for menus. */
export function StepGrid({ onAdd, compact }: { onAdd: (choice: StepChoice) => void; compact?: boolean }) {
  return (
    <div className="flex flex-col gap-3">
      {stepGroups.map((g) => (
        <div key={g.title}>
          <p className="label px-1 pb-1.5">{g.title}</p>
          <div className="grid grid-cols-2 gap-1">
            {g.items.map((s) => (
              <button
                key={s.choice}
                type="button"
                title={s.hint}
                onClick={() => onAdd(s.choice)}
                className="group/step flex items-start gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-surface"
              >
                <span className={cn("mt-px grid size-6 shrink-0 place-items-center rounded-md transition-transform group-hover/step:scale-110", familyTone[choiceFamily(s.choice)].tile)}>
                  <s.icon size={13} strokeWidth={1.8} />
                </span>
                <span className="min-w-0">
                  <span className="block text-[13px] leading-6 font-medium">{s.word}</span>
                  {!compact && <span className="block text-[11.5px] leading-tight text-muted">{s.hint}</span>}
                </span>
              </button>
            ))}
          </div>
        </div>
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
    case "tunnel":
      return "Local tunnel";
    default:
      return stepLabel(n);
  }
}

const stepTitle: Record<string, string> = {
  splitter: "Traffic split",
  match: "Match",
  mirror: "Shadow copy",
  chaos: "Fault",
  mock: "Fixed response",
  redirect: "Redirect",
  tunnel: "Local tunnel",
  rewrite: "Rewrite path",
  headers: "Headers",
  body_rewrite: "Rewrite body",
  failover: "Failover",
  balance: "Load balance",
  retry: "Retry",
  limit: "Rate limit on this route",
  login: "Login on this route",
  cache: "Cache on this route",
  maintenance: "Maintenance page",
  waitroom: "Waiting room",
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
  onPromote,
}: {
  site: ApiDomain;
  node: ApiNode;
  services: ApiService[];
  readOnly: boolean;
  onChange: (patch: Partial<ApiNode>, what: string) => void;
  onEdgeWeight: (edgeId: string, weight: number) => void;
  onRemove: () => void;
  onBack: () => void;
  /** failover: make this cable the main one */
  onPromote?: (edgeId: string) => void;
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

      {node.kind === "match" && <MatchForm key={node.match_on ?? "header"} node={node} f={f} readOnly={readOnly} onChange={onChange} to={outs[0] ? nodeName(site, outs[0].to, services) : undefined} />}

      {node.kind !== "match" && node.kind in moreForms && (
        <StepForm site={site.id === "loose" ? undefined : site} node={node} f={f} readOnly={readOnly} onChange={onChange} outs={outs.map((e) => ({ id: e.id, name: nodeName(site, e.to, services) }))} onPromote={onPromote} />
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

/* ---------------- the editors for matches and the newer steps ---------------- */

type Patch = (patch: Partial<ApiNode>, what: string) => void;

const lines = (s: string) =>
  s
    .split(/[\n,]/)
    .map((x) => x.trim())
    .filter(Boolean);

/** A list typed one per line (or comma separated), committed when it loses focus. */
function LinesField({ id, label, value, onCommit, readOnly, placeholder, rows = 3 }: { id: string; label: string; value: string[]; onCommit: (v: string[]) => void; readOnly?: boolean; placeholder?: string; rows?: number }) {
  const [v, setV] = useState(value.join("\n"));
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <textarea
        id={id}
        rows={rows}
        className="input h-auto resize-none py-2 font-mono text-[12.5px]"
        value={v}
        readOnly={readOnly}
        placeholder={placeholder}
        spellCheck={false}
        onChange={(e) => setV(e.target.value)}
        onBlur={() => lines(v).join("\n") !== value.join("\n") && onCommit(lines(v))}
      />
    </div>
  );
}

/** Header pairs, one "Name: value" per line. */
function PairsField({ id, label, value, onCommit, readOnly, placeholder }: { id: string; label: string; value: Record<string, string>; onCommit: (v: Record<string, string>) => void; readOnly?: boolean; placeholder?: string }) {
  const text = (m: Record<string, string>) =>
    Object.entries(m)
      .map(([k, x]) => `${k}: ${x}`)
      .join("\n");
  const [v, setV] = useState(text(value));
  const parse = (s: string) => {
    const out: Record<string, string> = {};
    for (const l of s.split("\n")) {
      const i = l.indexOf(":");
      if (i > 0) out[l.slice(0, i).trim()] = l.slice(i + 1).trim();
    }
    return out;
  };
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <textarea
        id={id}
        rows={3}
        className="input h-auto resize-none py-2 font-mono text-[12.5px]"
        value={v}
        readOnly={readOnly}
        placeholder={placeholder}
        spellCheck={false}
        onChange={(e) => setV(e.target.value)}
        onBlur={() => text(parse(v)) !== text(value) && onCommit(parse(v))}
      />
    </div>
  );
}

/** Small toggles in a row: methods, days. */
function Chips<T extends string | number>({ label, options, value, onChange, readOnly }: { label: string; options: { value: T; label: string }[]; value: T[]; onChange: (v: T[]) => void; readOnly?: boolean }) {
  return (
    <div className="field">
      <span className="field-label">{label}</span>
      <div className="flex flex-wrap gap-1.5">
        {options.map((o) => {
          const on = value.includes(o.value);
          return (
            <button
              key={String(o.value)}
              type="button"
              aria-pressed={on}
              disabled={readOnly}
              onClick={() => onChange(on ? value.filter((x) => x !== o.value) : [...value, o.value])}
              className={cn("h-8 rounded-full px-3 text-[12.5px] font-medium transition-colors", on ? "bg-ink text-white" : "bg-surface text-ink-2 hover:bg-surface-2")}
            >
              {o.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}

const matchKinds: { value: MatchOn; label: string; choice: StepChoice }[] = [
  { value: "path", label: "Path", choice: "match_path" },
  { value: "header", label: "Header", choice: "match" },
  { value: "method", label: "Method", choice: "match_method" },
  { value: "query", label: "Query", choice: "match_query" },
  { value: "ip", label: "Address", choice: "match_ip" },
  { value: "country", label: "Country", choice: "match_country" },
  { value: "schedule", label: "Time", choice: "match_schedule" },
];

function MatchForm({ node, f, readOnly, onChange, to }: { node: ApiNode; f: string; readOnly: boolean; onChange: Patch; to?: string }) {
  const on = node.match_on ?? "header";
  const set = (patch: Partial<ApiNode>, what: string) => onChange(patch, what);
  return (
    <>
      <div className="field">
        <span className="field-label">Compare</span>
        <div className="seg flex-wrap" role="group" aria-label="What this match compares">
          {matchKinds.map((m) => (
            <button
              key={m.value}
              type="button"
              aria-pressed={on === m.value}
              disabled={readOnly}
              onClick={() => on !== m.value && set({ days: undefined, time_from: undefined, time_to: undefined, tz: undefined, ...stepChoices[m.choice].props }, `match on ${m.label.toLowerCase()}`)}
            >
              {m.label}
            </button>
          ))}
        </div>
      </div>

      {on === "header" && (
        <>
          <Field id={`${f}-h`} label="Header or cookie" value={node.header ?? ""} readOnly={readOnly} onCommit={(v) => set({ header: v.trim() }, `match on ${v.trim()}`)} />
          <Field id={`${f}-v`} label="Equals" value={node.value ?? ""} readOnly={readOnly} onCommit={(v) => set({ value: v }, `match value ${v}`)} />
        </>
      )}
      {on === "path" && (
        <LinesField
          id={`${f}-p`}
          label="Paths"
          value={lines(node.value ?? "")}
          readOnly={readOnly}
          placeholder={"/api\n/v2*"}
          onCommit={(v) => set({ value: v.join(",") }, `match paths ${v.join(", ")}`)}
        />
      )}
      {on === "path" && <p className="-mt-3 text-[12.5px] text-muted">/api covers /api and everything under it, not /apis. End with * for any path that starts so.</p>}
      {on === "method" && (
        <Chips
          label="Methods"
          readOnly={readOnly}
          value={lines(node.value ?? "").map((x) => x.toUpperCase())}
          options={["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"].map((m) => ({ value: m, label: m }))}
          onChange={(v) => set({ value: v.join(",") }, `match methods ${v.join(", ")}`)}
        />
      )}
      {on === "query" && (
        <>
          <Field id={`${f}-q`} label="Query parameter" value={node.header ?? ""} readOnly={readOnly} onCommit={(v) => set({ header: v.trim() }, `match ?${v.trim()}`)} />
          <Field id={`${f}-qv`} label="Equals (empty: any value)" value={node.value ?? ""} readOnly={readOnly} onCommit={(v) => set({ value: v }, `match ?${node.header}=${v}`)} />
        </>
      )}
      {on === "ip" && (
        <LinesField
          id={`${f}-ip`}
          label="Visitor addresses and ranges"
          value={lines(node.value ?? "")}
          readOnly={readOnly}
          placeholder={"203.0.113.7\n10.0.0.0/8"}
          onCommit={(v) => set({ value: v.join(",") }, `match addresses ${v.join(", ")}`)}
        />
      )}
      {on === "country" && (
        <LinesField
          id={`${f}-c`}
          label="Countries (two-letter codes)"
          value={lines(node.value ?? "")}
          readOnly={readOnly}
          rows={2}
          placeholder={"ID\nSG"}
          onCommit={(v) => set({ value: v.map((x) => x.toUpperCase()).join(",") }, `match countries ${v.join(", ")}`)}
        />
      )}
      {on === "country" && <p className="-mt-3 text-[12.5px] text-muted">The country comes from Cloudflare, or from the GeoIP file when the edge has one.</p>}
      {on === "schedule" && (
        <>
          <Chips
            label="Days (none: every day)"
            readOnly={readOnly}
            value={node.days ?? []}
            options={["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].map((d, i) => ({ value: i, label: d }))}
            onChange={(v) => set({ days: [...v].sort() }, "match days")}
          />
          <div className="grid grid-cols-2 gap-3">
            <Field id={`${f}-from`} label="From" type="time" value={node.time_from ?? ""} readOnly={readOnly} onCommit={(v) => set({ time_from: v }, `match from ${v}`)} />
            <Field id={`${f}-to`} label="Until" type="time" value={node.time_to ?? ""} readOnly={readOnly} onCommit={(v) => set({ time_to: v }, `match until ${v}`)} />
          </div>
          <Field id={`${f}-tz`} label="Time zone" value={node.tz ?? ""} readOnly={readOnly} onCommit={(v) => set({ tz: v.trim() }, `match time zone ${v.trim()}`)} />
        </>
      )}

      <p className="text-[12.5px] text-muted">
        Requests that match go to <span className="font-medium text-ink">{to ?? "nothing yet"}</span>; the rest take the everyday route. Matches are tried top to bottom, the first one wins.
      </p>
    </>
  );
}

const moreForms: Record<string, true> = { rewrite: true, headers: true, body_rewrite: true, failover: true, balance: true, retry: true, limit: true, login: true, cache: true, maintenance: true, waitroom: true };

function StepForm({
  site,
  node,
  f,
  readOnly,
  onChange,
  outs,
  onPromote,
}: {
  /** the site it belongs to; missing for a loose step */
  site?: ApiDomain;
  node: ApiNode;
  f: string;
  readOnly: boolean;
  onChange: Patch;
  outs: { id: string; name: string }[];
  onPromote?: (edgeId: string) => void;
}) {
  const num = (s: string, fallback: number) => (Number.isFinite(Number(s)) && s.trim() !== "" ? Number(s) : fallback);
  const next = outs[0]?.name ?? "nothing yet";
  const note = (t: React.ReactNode) => <p className="text-[12.5px] text-muted">{t}</p>;
  switch (node.kind) {
    case "rewrite": {
      // Shown with the paths that really reach this step (from the path match in front of it).
      const reaching = site ? pathsReaching(site, node.id) : null;
      const miss = site ? rewriteMiss(site, node) : null;
      const strip = (node.strip_prefix ?? "").replace(/\/$/, "");
      const examples = (
        reaching
          ? reaching.flatMap((p) => (p.endsWith("*") ? [p.slice(0, -1) + "x"] : [p.replace(/\/$/, "") || "/", `${p.replace(/\/$/, "")}/page`]))
          : [strip || "/", `${strip}/users`]
      )
        .map((p) => p.replace(/\/+/g, "/") || "/")
        .filter((p, i, all) => all.indexOf(p) === i)
        .slice(0, 4);
      return (
        <>
          <div className="grid grid-cols-2 gap-3">
            <Field id={`${f}-sp`} label="Remove from the front" value={node.strip_prefix ?? ""} readOnly={readOnly} onCommit={(v) => onChange({ strip_prefix: v.trim() || undefined }, `rewrite removes ${v.trim() || "nothing"}`)} />
            <Field id={`${f}-ap`} label="Put in front" value={node.add_prefix ?? ""} readOnly={readOnly} onCommit={(v) => onChange({ add_prefix: v.trim() || undefined }, `rewrite adds ${v.trim() || "nothing"}`)} />
          </div>
          <div className="flex flex-col gap-1 rounded-xl bg-surface px-3 py-2.5 font-mono text-[12.5px]">
            {reaching && <span className="mb-1 font-sans text-[11.5px] text-muted">What reaches this step ({reaching.join(", ")}) becomes:</span>}
            {examples.map((p) => {
              const after = rewritePath(p, node.strip_prefix, node.add_prefix);
              return (
                <span key={p} className="flex items-center gap-2">
                  <span className="truncate">{p}</span>
                  <span className="text-muted">→</span>
                  <span className={cn("truncate font-medium", after === p && "text-muted")}>{after}</span>
                </span>
              );
            })}
          </div>
          {miss && (
            <div role="alert" className="flex gap-2.5 rounded-xl border border-warn/30 bg-warn-soft px-3 py-2.5 text-[12.5px] text-ink-2">
              <TriangleAlert size={15} className="mt-px shrink-0 text-warn" />
              <span>
                Only requests to <span className="font-mono">{miss.paths.join(", ")}</span> get here, so <span className="font-mono">{miss.strip}</span> is never removed. A request to{" "}
                <span className="font-mono">{miss.strip}/…</span> (like the assets a page loads) doesn&apos;t match and takes another route. To send those here too, add{" "}
                <span className="font-mono">{miss.strip}</span> to the path match in front of this step.
              </span>
            </div>
          )}
          {note(<>Then on to {next}. Visitors still see the address they asked for.</>)}
        </>
      );
    }
    case "headers":
      return (
        <>
          <p className="label">On the way in, to {next}</p>
          <PairsField id={`${f}-sq`} label="Set" value={node.set_request_headers ?? {}} readOnly={readOnly} placeholder="X-Tenant: acme" onCommit={(v) => onChange({ set_request_headers: v }, "headers: set on requests")} />
          <LinesField id={`${f}-rq`} label="Remove" rows={2} value={node.remove_request_headers ?? []} readOnly={readOnly} placeholder="X-Debug" onCommit={(v) => onChange({ remove_request_headers: v }, "headers: removed from requests")} />
          <p className="label mt-2">On the way out, to the visitor</p>
          <PairsField id={`${f}-ss`} label="Set" value={node.set_response_headers ?? {}} readOnly={readOnly} placeholder={"X-Frame-Options: DENY\nAccess-Control-Allow-Origin: *"} onCommit={(v) => onChange({ set_response_headers: v }, "headers: set on answers")} />
          <LinesField id={`${f}-rs`} label="Remove" rows={2} value={node.remove_response_headers ?? []} readOnly={readOnly} placeholder="Server" onCommit={(v) => onChange({ remove_response_headers: v }, "headers: removed from answers")} />
        </>
      );
    case "body_rewrite":
      return <BodyRulesEditor node={node} f={f} readOnly={readOnly} onChange={onChange} next={next} />;
    case "failover":
      return (
        <>
          <ol className="flex flex-col gap-1.5">
            {outs.map((o, i) => (
              <li key={o.id} className="flex items-center gap-3 rounded-xl bg-surface px-3 py-2">
                <span className={cn("num grid size-6 shrink-0 place-items-center rounded-full text-[11.5px] font-semibold", i === 0 ? "bg-ink text-white" : "bg-bg text-ink-2")}>{i + 1}</span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[13px] font-medium">{o.name}</span>
                  <span className="block text-[11.5px] text-muted">{i === 0 ? "main" : `backup ${i}`}</span>
                </span>
                {i > 0 && !readOnly && onPromote && (
                  <button type="button" className="btn btn--quiet btn--sm" onClick={() => onPromote(o.id)}>
                    Make main
                  </button>
                )}
              </li>
            ))}
          </ol>
          {note(
            outs.length < 2
              ? "Drag a second cable from this step to a backup service."
              : "Every request goes to the main one. When it is down or answers 502, 503 or 504, the next one answers instead, and the visitor never sees the failure.",
          )}
        </>
      );
    case "balance":
      return (
        <>
          <Choice
            label="How to pick"
            value={node.balance ?? "round_robin"}
            onChange={(v) => !readOnly && onChange({ balance: v }, `balance ${v.replace("_", " ")}`)}
            options={[
              { value: "round_robin", label: "In turn", hint: "One each, in order" },
              { value: "least_conn", label: "Least busy", hint: "Fewest open requests" },
              { value: "sticky", label: "Sticky", hint: "Same visitor, same service" },
              { value: "random", label: "Random", hint: "Any of them" },
            ]}
          />
          {note(
            outs.length < 2
              ? "Drag more cables from this step to the services that share the load."
              : `Shared between ${outs.map((o) => o.name).join(", ")}. A service that is down is skipped; a failed request gets one more try on another.`,
          )}
        </>
      );
    case "retry":
      return (
        <>
          <div className="grid grid-cols-2 gap-3">
            <Field id={`${f}-n`} label="Tries again" type="number" unit="times" value={node.retries ?? 0} readOnly={readOnly} onCommit={(v) => onChange({ retries: Math.max(0, Math.min(5, num(v, 2))) }, `retry ${v} times`)} />
            <Field id={`${f}-t`} label="Time limit per try" type="number" unit="ms" value={node.timeout_ms ?? 0} readOnly={readOnly} onCommit={(v) => onChange({ timeout_ms: Math.max(0, num(v, 0)) }, `retry time limit ${v} ms`)} />
          </div>
          {note(<>After a 502, 503, 504 or the time limit, {next} is asked again. Only GET, HEAD, OPTIONS, PUT and DELETE: a POST could be done twice.</>)}
        </>
      );
    case "limit":
      return (
        <>
          <div className="grid grid-cols-2 gap-3">
            <Field id={`${f}-r`} label="Requests a second" type="number" value={node.limit_rps ?? 1} readOnly={readOnly} onCommit={(v) => onChange({ limit_rps: Math.max(1, num(v, 5)) }, `route limit ${v}/s`)} />
            <Field id={`${f}-b`} label="Burst" type="number" value={node.limit_burst ?? 0} readOnly={readOnly} onCommit={(v) => onChange({ limit_burst: Math.max(0, num(v, 0)) }, `route limit burst ${v}`)} />
          </div>
          {note("Per visitor address, on this route only. Beyond it, visitors get 429 and try again a second later.")}
        </>
      );
    case "login":
      return (
        <>
          <Field id={`${f}-u`} label="Username" value={node.login_user ?? ""} readOnly={readOnly} onCommit={(v) => onChange({ login_user: v.trim() }, `route login user ${v.trim()}`)} />
          <Field
            id={`${f}-pw`}
            label={node.has_login || node.login_password ? "New password (empty: keep it)" : "Password"}
            type="password"
            value=""
            readOnly={readOnly}
            onCommit={(v) => v && onChange({ login_password: v }, "route login password")}
          />
          {note(<>Visitors are asked for these before {next}. The password is kept on the edge as a hash only, and the service never sees it.</>)}
        </>
      );
    case "cache":
      return (
        <>
          <Field id={`${f}-ttl`} label="Keep answers for" type="number" unit="seconds" value={node.cache_ttl_s ?? 60} readOnly={readOnly} onCommit={(v) => onChange({ cache_ttl_s: Math.max(1, num(v, 60)) }, `route cache ${v} s`)} />
          <div className="-mt-3 flex flex-wrap gap-1.5">
            {[
              [60, "1 min"],
              [300, "5 min"],
              [3600, "1 hour"],
              [86400, "1 day"],
            ].map(([s, w]) => (
              <button key={s} type="button" disabled={readOnly} onClick={() => onChange({ cache_ttl_s: s as number }, `route cache ${w}`)} className={cn("h-7 rounded-full px-2.5 text-[12px] font-medium", node.cache_ttl_s === s ? "bg-ink text-white" : "bg-surface text-ink-2 hover:bg-surface-2")}>
                {w}
              </button>
            ))}
          </div>
          {note(<>GET answers from {next} are kept and given again without asking. Never for visitors with a cookie or a login, never answers that set a cookie.</>)}
        </>
      );
    case "maintenance":
      return (
        <>
          <BodyField id={`${f}-msg`} label="Message" rows={3} value={node.mock_body ?? ""} readOnly={readOnly} onCommit={(v) => onChange({ mock_body: v }, "maintenance message")} />
          <LinesField
            id={`${f}-allow`}
            label="Still let these addresses in"
            value={node.allow_ips ?? []}
            readOnly={readOnly}
            placeholder={"203.0.113.7\n10.0.0.0/8"}
            onCommit={(v) => onChange({ allow_ips: v }, "maintenance: who still gets in")}
          />
          {note(outs.length ? <>Everyone else gets a 503 page that says it will be back soon. Listed addresses go on to {next}.</> : "Everyone gets a 503 page that says it will be back soon.")}
        </>
      );
    case "waitroom":
      return (
        <>
          <Field id={`${f}-max`} label="At most, at once" type="number" unit="requests" value={node.max_active ?? 100} readOnly={readOnly} onCommit={(v) => onChange({ max_active: Math.max(1, num(v, 100)) }, `waiting room ${v}`)} />
          {note(<>Requests beyond that wait on a short page that tries again by itself every 10 seconds, so {next} is never swamped.</>)}
        </>
      );
  }
  return null;
}

const TYPES_DEFAULT = "text/html, text/css, text/plain, text/javascript, application/javascript, application/json, application/xml, text/xml, image/svg+xml";

/**
 * The rules of a body rewrite: each a find and a replace, plain text or regex, any case or not,
 * run in order. Below them, a sample to try them on, rewritten as you type.
 */
function BodyRulesEditor({ node, f, readOnly, onChange, next }: { node: ApiNode; f: string; readOnly: boolean; onChange: Patch; next: string }) {
  const [rules, setRules] = useState<BodyRule[]>(node.body_rules ?? []);
  // Saved rules changed elsewhere (undo, discard): show those. Not a remount, so typing keeps focus.
  const saved = JSON.stringify(node.body_rules ?? []);
  const [seen, setSeen] = useState(saved);
  if (saved !== seen) {
    setSeen(saved);
    setRules(node.body_rules ?? []);
  }
  const [sample, setSample] = useState(`<link href="/assets/app.css">\n<script src="/assets/app.js"></script>\n<a href="http://internal:8080/x">x</a>`);
  const commit = (rs: BodyRule[], what: string) => {
    setRules(rs);
    onChange({ body_rules: rs.filter((r) => r.find) }, what);
  };
  const edit = (i: number, patch: Partial<BodyRule>) => setRules((rs) => rs.map((r, k) => (k === i ? { ...r, ...patch } : r)));
  const changed = JSON.stringify(rules.filter((r) => r.find)) !== JSON.stringify(node.body_rules ?? []);
  const { out, count, errors } = previewBodyRules(sample, rules);
  const toggle = (on: boolean) => cn("h-7 rounded-md px-2 font-mono text-[12px] font-semibold transition-colors", on ? "bg-ink text-white" : "bg-bg text-muted hover:text-ink");
  return (
    <>
      <div className="flex flex-col gap-2">
        {rules.map((r, i) => (
          <div key={i} className="flex flex-col gap-1.5 rounded-xl bg-surface p-2.5">
            <div className="flex items-center gap-1.5">
              <span className="num w-5 shrink-0 text-center text-[11.5px] text-muted">{i + 1}</span>
              <input
                aria-label={`Rule ${i + 1}: find`}
                className="input h-8 min-w-0 flex-1 px-2 font-mono text-[12.5px]"
                placeholder={r.regex ? "https?://internal(:\\d+)?" : '"/assets/'}
                value={r.find}
                readOnly={readOnly}
                spellCheck={false}
                onChange={(e) => edit(i, { find: e.target.value })}
                onBlur={() => changed && commit(rules, `body rewrite: rule ${i + 1}`)}
              />
            </div>
            <div className="flex items-center gap-1.5">
              <span className="w-5 shrink-0 text-center text-[12px] text-muted">→</span>
              <input
                aria-label={`Rule ${i + 1}: replace with`}
                className="input h-8 min-w-0 flex-1 px-2 font-mono text-[12.5px]"
                placeholder={r.regex ? "https://example.com$1" : '"/home/assets/'}
                value={r.replace}
                readOnly={readOnly}
                spellCheck={false}
                onChange={(e) => edit(i, { replace: e.target.value })}
                onBlur={() => changed && commit(rules, `body rewrite: rule ${i + 1}`)}
              />
            </div>
            <div className="flex items-center gap-1 pl-6">
              <button type="button" disabled={readOnly} aria-pressed={!!r.regex} title="Regex (RE2): groups as $1 or ${name}" className={toggle(!!r.regex)} onClick={() => commit(rules.map((x, k) => (k === i ? { ...x, regex: !x.regex } : x)), `body rewrite: rule ${i + 1} ${r.regex ? "plain text" : "regex"}`)}>
                .*
              </button>
              <button type="button" disabled={readOnly} aria-pressed={!!r.ignore_case} title="Any case" className={toggle(!!r.ignore_case)} onClick={() => commit(rules.map((x, k) => (k === i ? { ...x, ignore_case: !x.ignore_case } : x)), `body rewrite: rule ${i + 1} case`)}>
                Aa
              </button>
              {errors[i] && <span className="min-w-0 flex-1 truncate pl-1 text-[11.5px] text-err" title={errors[i] ?? ""}>{errors[i]}</span>}
              {!readOnly && (
                <button type="button" aria-label={`Remove rule ${i + 1}`} className="ml-auto grid size-7 place-items-center rounded-md text-faint hover:bg-err-soft hover:text-err" onClick={() => commit(rules.filter((_, k) => k !== i), "body rewrite: removed a rule")}>
                  <Trash2 size={13} />
                </button>
              )}
            </div>
          </div>
        ))}
        {!readOnly && (
          <button type="button" className="btn btn--secondary btn--sm self-start" onClick={() => setRules((rs) => [...rs, { find: "", replace: "" }])}>
            <Plus size={14} /> Add a rule
          </button>
        )}
      </div>

      <div className="field">
        <label htmlFor={`${f}-sample`}>Try it on</label>
        <textarea id={`${f}-sample`} rows={3} className="input h-auto resize-y py-2 font-mono text-[12px]" value={sample} spellCheck={false} onChange={(e) => setSample(e.target.value)} />
        <div className="mt-1.5 rounded-xl bg-surface px-3 py-2">
          <p className="mb-1 text-[11.5px] text-muted">
            {count} {count === 1 ? "replacement" : "replacements"}
          </p>
          <pre className="font-mono text-[12px] break-all whitespace-pre-wrap">{out || " "}</pre>
        </div>
      </div>

      <details className="text-[13px]">
        <summary className="cursor-pointer text-muted">Which answers, redirects and cookies</summary>
        <div className="mt-3 flex flex-col gap-4">
          <LinesField id={`${f}-types`} label="Rewrite these types (empty: the usual text types)" rows={2} value={node.body_types ?? []} readOnly={readOnly} placeholder={TYPES_DEFAULT} onCommit={(v) => onChange({ body_types: v }, "body rewrite: types")} />
          <Field id={`${f}-max`} label="Largest answer to rewrite (0: 2048)" type="number" unit="KB" value={node.body_max_kb ?? 0} readOnly={readOnly} onCommit={(v) => onChange({ body_max_kb: Math.max(0, Number(v) || 0) }, `body rewrite: up to ${v} KB`)} />
          <div className="grid grid-cols-2 gap-3">
            <Field id={`${f}-lf`} label="Redirects starting with" value={node.location_from ?? ""} readOnly={readOnly} onCommit={(v) => onChange({ location_from: v.trim() || undefined }, "body rewrite: redirects")} />
            <Field id={`${f}-lt`} label="Start with instead" value={node.location_to ?? ""} readOnly={readOnly} onCommit={(v) => onChange({ location_to: v.trim() || undefined }, "body rewrite: redirects")} />
          </div>
          <p className="-mt-2 text-[12.5px] text-muted">Also moves a cookie&apos;s Path, so a login cookie set for /app works under /home/app.</p>
        </div>
      </details>

      <p className="text-[12.5px] text-muted">
        Answers from {next} are held until whole, rewritten, then sent. Images, streams, answers over the size limit and brotli-packed ones pass unchanged; the edge asks {next} for an answer it can read.
      </p>
    </>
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

function BodyField({ id, value, onCommit, readOnly, label = "Body", rows = 6 }: { id: string; value: string; onCommit: (v: string) => void; readOnly?: boolean; label?: string; rows?: number }) {
  const [v, setV] = useState(value);
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <textarea id={id} rows={rows} readOnly={readOnly} className="input h-auto resize-y py-2 font-mono text-[12.5px]" value={v} onChange={(e) => setV(e.target.value)} onBlur={() => v !== value && onCommit(v)} />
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
  const live = checkLive[slot];
  const n = live ? (site.stats?.checks?.[live.stat] ?? 0) : 0;
  return (
    <EditorContext.Provider value={store}>
      {/* What this check did just now, before how it is set */}
      {live && (
        <div className="flex items-baseline gap-2 border-b border-line px-6 pt-4 pb-3 text-[13px]">
          <span className={cn("figure text-[20px]", n > 0 && (live.stop ? "text-err" : "text-accent"))}>{n}</span>
          <span className="text-muted">
            {live.verb} in the last minute
            {(site.stats?.rps ?? 0) > 0 ? ` · of ${Math.round((site.stats?.rps ?? 0) * 60)} requests` : ""}
          </span>
        </div>
      )}
      <div className={cn("flex min-h-0 flex-1 flex-col", readOnly && "pointer-events-none opacity-70")}>
        <SlotPanel id={slot} />
      </div>
    </EditorContext.Provider>
  );
}

/** Which live count belongs to which check, and what it means (stats.checks from the engine). */
const checkLive: Partial<Record<Slot, { stat: string; verb: string; stop?: boolean }>> = {
  rate_limit: { stat: "rate_limit", verb: "requests slowed down", stop: true },
  geo_ip: { stat: "geo_ip", verb: "requests blocked by country or network", stop: true },
  waf: { stat: "waf", verb: "requests blocked by the firewall", stop: true },
  auth: { stat: "auth", verb: "requests refused at the login wall", stop: true },
  cache: { stat: "cache_hit", verb: "requests answered from the cache" },
  sanitizer: { stat: "cleaned", verb: "error answers cleaned" },
};
