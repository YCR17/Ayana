"use client";

import { Link } from "@/lib/nav";
import { ArrowLeft, Trash2, X } from "lucide-react";
import { cn } from "@/lib/format";
import { healthTone, toneText } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import { EdgeChecks } from "@/components/pipeline/pipeline";
import { SlotPanel } from "./slot-panel";
import { hasSource, type FlowNodeData } from "./graph";
import { kindMeta } from "./nodes";
import { useEditor } from "./store";

function Head({ title, sub, onBack }: { title: React.ReactNode; sub?: React.ReactNode; onBack?: () => void }) {
  const select = useEditor((s) => s.select);
  return (
    <div className="flex items-start gap-2 px-6 pt-6 pb-5">
      {onBack && (
        <button type="button" onClick={onBack} aria-label="Back to edge checks" className="btn btn--quiet btn--sm -ml-2 px-1.5">
          <ArrowLeft size={16} />
        </button>
      )}
      <div className="min-w-0 flex-1">
        <h2 className="display truncate text-[20px]">{title}</h2>
        {sub && <p className="mt-1 text-[13px] text-muted">{sub}</p>}
      </div>
      <button type="button" onClick={() => select(null)} aria-label="Close" className="btn btn--quiet btn--sm -mr-2 px-1.5">
        <X size={16} />
      </button>
    </div>
  );
}

function NumberField({ label, value, unit, onCommit, max }: { label: string; value: number; unit?: string; onCommit: (v: number) => void; max?: number }) {
  const id = `f-${label.replace(/\W+/g, "-").toLowerCase()}`;
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <div className="relative">
        <input
          id={id}
          key={value}
          className="input num pr-14"
          type="number"
          inputMode="numeric"
          min={0}
          max={max}
          defaultValue={value}
          onBlur={(e) => {
            const v = Number(e.target.value);
            if (!Number.isNaN(v) && v !== value) onCommit(v);
          }}
        />
        {unit && <span className="pointer-events-none absolute top-1/2 right-3 -translate-y-1/2 text-[13px] text-muted">{unit}</span>}
      </div>
    </div>
  );
}

function TextField({ label, value, onCommit }: { label: string; value: string; onCommit: (v: string) => void }) {
  const id = `f-${label.replace(/\W+/g, "-").toLowerCase()}`;
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <input id={id} key={value} className="input" defaultValue={value} onBlur={(e) => e.target.value !== value && onCommit(e.target.value)} />
    </div>
  );
}

function Toggle({ label, checked, onChange }: { label: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <div className="flex items-center justify-between">
      <span className="font-medium">{label}</span>
      <Switch checked={checked} label={label} onChange={onChange} />
    </div>
  );
}

/* ---------------- Nodes ---------------- */

function NodePanel({ id }: { id: string }) {
  const node = useEditor((s) => s.nodes.find((n) => n.id === id));
  const edges = useEditor((s) => s.edges);
  const nodes = useEditor((s) => s.nodes);
  const updateNode = useEditor((s) => s.updateNode);
  const setWeight = useEditor((s) => s.setWeight);
  const onConnect = useEditor((s) => s.onConnect);
  const removeSelected = useEditor((s) => s.removeSelected);

  if (!node) return null;
  const d = node.data;
  const out = edges.filter((e) => e.source === id);
  const incoming = edges.filter((e) => e.target === id);
  const up = (patch: Partial<FlowNodeData>, note: string) => updateNode(id, patch, note);
  const sources = nodes.filter((n) => n.id !== id && hasSource[n.data.kind]);
  const titleOf = (nid: string) => nodes.find((n) => n.id === nid)?.data.title;

  if (d.kind === "router") {
    return (
      <>
        <Head title="Edge checks" sub="Every request passes these, top to bottom." />
        <div className="px-6">
          <EdgeChecks />
        </div>
      </>
    );
  }

  return (
    <>
      <Head title={d.title} sub={d.kind === "upstream" ? ({ service: "Service", address: "One-off address", container: "Container" } as const)[d.source ?? "service"] : kindMeta[d.kind].label} />
      <div className="flex flex-1 flex-col gap-6 overflow-y-auto px-6 pb-6">
        {incoming.length === 0 && (
          <div className="field rounded-lg bg-accent-soft p-4">
            <label htmlFor="connect-from" className="text-accent">
              Send traffic here from
            </label>
            <select
              id="connect-from"
              className="input"
              defaultValue=""
              onChange={(e) => e.target.value && onConnect({ source: e.target.value, target: id, sourceHandle: null, targetHandle: null })}
            >
              <option value="" disabled>
                Choose a step
              </option>
              {sources.map((n) => (
                <option key={n.id} value={n.id}>
                  {n.data.title}
                </option>
              ))}
            </select>
          </div>
        )}

        {d.kind === "splitter" && (
          <div className="flex flex-col gap-6">
            {out.length === 0 && <p className="text-muted">Add two services and send traffic to them from here.</p>}
            {out.map((e) => {
              const w = e.data?.weight ?? 0;
              return (
                <div key={e.id} className="field">
                  <div className="flex items-baseline justify-between">
                    <label htmlFor={`w-${e.id}`} className="text-[14px] font-medium text-ink">
                      {titleOf(e.target)}
                    </label>
                    <span className="figure text-[22px]">{w}%</span>
                  </div>
                  <input id={`w-${e.id}`} type="range" className="range" min={0} max={100} step={5} value={w} onChange={(ev) => setWeight(e.id, Number(ev.target.value))} />
                </div>
              );
            })}
            {out.length === 2 && (
              <div className="flex gap-2">
                {out.map((e) => (
                  <button key={e.id} type="button" className="btn btn--secondary btn--sm flex-1" onClick={() => setWeight(e.id, 100)}>
                    All to {titleOf(e.target)}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {d.kind === "upstream" && (
          <>
            <div className="flex items-center gap-2 text-ink-2">
              <span className={cn("capitalize", toneText[healthTone(d.health ?? "healthy")])}>{d.health}</span>
              <span className="text-faint">·</span>
              <span className="text-muted">
                {d.source === "service" ? "Service" : d.source === "container" ? `Container${d.image ? ` · ${d.image.split("/").pop()}` : ""}` : "One-off address"}
              </span>
            </div>
            {d.source === "service" ? (
              <div className="tile flex items-center justify-between gap-3 !p-4">
                <span className="min-w-0">
                  <span className="block truncate text-[14px]">{d.target?.replace(/^https?:\/\//, "")}</span>
                  <span className="block text-[12.5px] text-muted">Health check {d.health_path ?? "/healthz"} · shared with other sites</span>
                </span>
                <Link href={`/services?open=${d.service_id}`} className="btn btn--secondary btn--sm shrink-0">
                  Edit service
                </Link>
              </div>
            ) : d.source === "container" ? (
              <p className="text-[13.5px] text-muted">
                Ayana follows this container on Docker. If its IP changes, the route follows. Now at <span className="text-ink-2">{d.target?.replace(/^https?:\/\//, "")}</span>
              </p>
            ) : (
              <TextField
                label="Address"
                value={d.target ?? ""}
                onCommit={(v) => {
                  const url = /^https?:\/\//i.test(v) ? v : `http://${v}`;
                  up({ target: url, title: url.replace(/^https?:\/\//i, "").split("/")[0] }, `${d.title} → ${url}`);
                }}
              />
            )}
            {/* a registered service keeps these on its own page; a one-off address keeps them here */}
            {d.source !== "service" && (
              <>
                <div className="grid grid-cols-2 gap-3">
                  <TextField label="Health check path" value={d.health_path ?? "/"} onCommit={(v) => up({ health_path: v }, `${d.title} health check → ${v}`)} />
                  <TextField label="Host header (optional)" value={d.host_header ?? ""} onCommit={(v) => up({ host_header: v || undefined }, `${d.title} Host header → ${v || "visitor’s"}`)} />
                </div>
                {d.target?.startsWith("https://") && (
                  <Toggle label="Accept self-signed certificates" checked={!!d.skip_tls_verify} onChange={(v) => up({ skip_tls_verify: v }, `${d.title} TLS check ${v ? "off" : "on"}`)} />
                )}
              </>
            )}
            <p className="pt-2 text-[15px] font-medium">On this route</p>
            <Toggle
              label="Cut off when failing"
              checked={d.cb_threshold !== undefined}
              onChange={(v) => up(v ? { cb_threshold: 50, cb_cooldown: 15 } : { cb_threshold: undefined, cb_cooldown: undefined }, `${d.title} breaker ${v ? "on" : "off"}`)}
            />
            {d.cb_threshold !== undefined && (
              <div className="grid grid-cols-2 gap-3">
                <NumberField label="At error rate" unit="%" max={100} value={d.cb_threshold} onCommit={(v) => up({ cb_threshold: v }, `${d.title} breaker → ${v}%`)} />
                <NumberField label="Retry after" unit="s" value={d.cb_cooldown ?? 15} onCommit={(v) => up({ cb_cooldown: v }, `${d.title} cooldown → ${v}s`)} />
              </div>
            )}
            <NumberField label="Let open requests finish for" unit="s" value={d.drain_timeout_sec ?? 30} onCommit={(v) => up({ drain_timeout_sec: v }, `${d.title} drain → ${v}s`)} />
          </>
        )}

        {d.kind === "match" && (
          <div className="grid grid-cols-2 gap-3">
            <TextField label="Header" value={d.header ?? ""} onCommit={(v) => up({ header: v }, `Match header → ${v}`)} />
            <TextField label="Value" value={d.value ?? ""} onCommit={(v) => up({ value: v }, `Match value → ${v}`)} />
          </div>
        )}

        {d.kind === "mirror" && (
          <div className="field">
            <div className="flex items-baseline justify-between">
              <label htmlFor="sample">Copy</label>
              <span className="figure text-[22px]">{d.sample_rate_pct}%</span>
            </div>
            <input id="sample" type="range" className="range" min={0} max={100} step={5} value={d.sample_rate_pct} onChange={(e) => up({ sample_rate_pct: Number(e.target.value) }, `Mirror → ${e.target.value}%`)} />
            <p className="text-[13px] text-muted">Copies never reach the visitor.</p>
          </div>
        )}

        {d.kind === "mock" && (
          <>
            <NumberField label="Status" value={d.mock_status ?? 200} onCommit={(v) => up({ mock_status: v }, `Mock status → ${v}`)} />
            <div className="field">
              <label htmlFor="mock-body">Body</label>
              <textarea
                id="mock-body"
                key={d.mock_body}
                className="input h-28 resize-none py-2 font-mono text-[12.5px]"
                defaultValue={d.mock_body}
                onBlur={(e) => e.target.value !== d.mock_body && up({ mock_body: e.target.value }, "Mock body changed")}
              />
            </div>
          </>
        )}

        {d.kind === "chaos" && (
          <div className="grid grid-cols-2 gap-3">
            <NumberField label="Extra delay" unit="ms" value={d.latency_ms ?? 0} onCommit={(v) => up({ latency_ms: v }, `Fault delay → ${v}ms`)} />
            <NumberField label="Fail" unit="%" max={100} value={d.error_rate_pct ?? 0} onCommit={(v) => up({ error_rate_pct: v }, `Fault errors → ${v}%`)} />
          </div>
        )}

        {d.kind === "tunnel" && <pre className="code">ayana-cli link --port {d.local_port}</pre>}

        {d.kind === "redirect" && (
          <>
            <TextField label="Send visitors to" value={d.redirect_url ?? ""} onCommit={(v) => up({ redirect_url: v }, `Redirect → ${v}`)} />
            <div className="field">
              <label htmlFor="redir-code">Kind</label>
              <select id="redir-code" className="input" value={d.redirect_code} onChange={(e) => up({ redirect_code: Number(e.target.value) as 301 | 302 | 307 | 308 }, `Redirect code → ${e.target.value}`)}>
                <option value={301}>301 · moved for good</option>
                <option value={308}>308 · moved for good, keep method</option>
                <option value={302}>302 · temporary</option>
                <option value={307}>307 · temporary, keep method</option>
              </select>
            </div>
            <Toggle label="Keep the path and query" checked={d.keep_path ?? true} onChange={(v) => up({ keep_path: v }, `Redirect keeps path ${v ? "on" : "off"}`)} />
            <p className="text-[13px] text-muted">
              /products?id=7 → {(d.redirect_url ?? "").replace(/\/$/, "")}
              {d.keep_path !== false ? "/products?id=7" : ""}
            </p>
          </>
        )}

        <button type="button" className="btn btn--quiet mt-auto self-start px-2 text-err" onClick={removeSelected}>
          <Trash2 size={14} /> Remove
        </button>
      </div>
    </>
  );
}

function EdgePanel({ id }: { id: string }) {
  const edge = useEditor((s) => s.edges.find((e) => e.id === id));
  const nodes = useEditor((s) => s.nodes);
  const onEdgesChange = useEditor((s) => s.onEdgesChange);
  const select = useEditor((s) => s.select);
  if (!edge) return null;
  const from = nodes.find((n) => n.id === edge.source)?.data.title;
  const to = nodes.find((n) => n.id === edge.target)?.data.title;
  const dd = edge.data;
  const err = dd?.err ?? 0;

  return (
    <>
      <Head title={`${from} → ${to}`} sub={dd?.shadow ? "Copy only" : "Live route"} />
      <div className="flex flex-col gap-8 px-6">
        <dl className="grid grid-cols-3 gap-4">
          {[
            ["req/s", dd?.rps ?? 0],
            ["p95 ms", dd?.p95 || "—"],
            ["5xx %", err],
          ].map(([k, v]) => (
            <div key={k as string}>
              <dd className={cn("figure text-[26px]", k === "5xx %" && err >= 5 && "text-err")}>{v}</dd>
              <dt className="mt-1 text-[13px] text-muted">{k}</dt>
            </div>
          ))}
        </dl>
        <button
          type="button"
          className="btn btn--quiet self-start px-2 text-err"
          onClick={() => {
            onEdgesChange([{ type: "remove", id }]);
            select(null);
          }}
        >
          <Trash2 size={14} /> Disconnect
        </button>
      </div>
    </>
  );
}

export function Drawer() {
  const selection = useEditor((s) => s.selection);
  const open = selection !== null;

  return (
    <aside
      aria-label="Details"
      aria-hidden={!open}
      inert={!open}
      className={cn(
        "absolute inset-y-0 right-0 z-10 flex w-full max-w-[420px] flex-col border-l border-line bg-bg shadow-[-24px_0_48px_rgba(17,17,17,0.06)] transition-transform duration-200 ease-[cubic-bezier(.2,.8,.2,1)]",
        open ? "translate-x-0" : "translate-x-full",
      )}
    >
      {selection?.type === "slot" && <SlotPanel id={selection.id} />}
      {selection?.type === "node" && <NodePanel id={selection.id} />}
      {selection?.type === "edge" && <EdgePanel id={selection.id} />}
    </aside>
  );
}
