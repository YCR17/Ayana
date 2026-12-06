"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { Check, ShieldCheck, Trash2 } from "lucide-react";
import type { Domain, WafMode } from "@/lib/types";
import { Link } from "@/lib/nav";
import type { ApiNode, ApiStepState, ApiWafCounts, ApiWafEvent, ApiWafSettings } from "@/lib/api-types";
import { api, API_URL, type ApiError } from "@/lib/api";
import { useEdgeData } from "@/lib/edge-data";
import { cn, fmtInt } from "@/lib/format";
import { Modal } from "@/components/ui/modal";
import { Switch } from "@/components/ui/switch";
import { BarList, Donut, StatTile, Tile } from "@/components/charts/kit";

export const cats: Record<string, { color: string; word: string }> = {
  SQLi: { color: "var(--ink)", word: "SQL injection" },
  XSS: { color: "var(--accent)", word: "Script injection" },
  LFI: { color: "#e2b04a", word: "File access" },
  RCE: { color: "var(--err)", word: "Command injection" },
  Protocol: { color: "#7c8aa5", word: "Bad request" },
};

const WINDOW = 30 * 60 * 1000;

const modeWord: Record<string, string> = {
  auto: "Automatic",
  internal: "Ayana’s own CA",
  wildcard: "Wildcard via Cloudflare DNS",
  upload: "Your own certificate",
  none: "No certificate here",
};

/** The site's HTTPS certificate in one line: who issued it and how long it has left. */
function HttpsStrip({ siteId, mode, daysLeft }: { siteId: string; mode: string; daysLeft: number }) {
  const certs = useEdgeData((s) => s.certs);
  const c = certs?.certificates.find((x) => x.site_id === siteId);
  if (!c) return null;
  const days = c.not_after ? daysLeft : null;
  const local = c.issuer?.includes("Ayana") || mode === "internal";
  const state =
    c.status === "active"
      ? { word: "Valid", tone: "text-ok", bar: "bg-ok" }
      : c.status === "pending"
        ? { word: "Being issued", tone: "text-warn", bar: "bg-warn" }
        : c.status === "none"
          ? { word: "Not on this edge", tone: "text-muted", bar: "bg-surface-2" }
          : c.status === "off"
            ? { word: "HTTPS is off", tone: "text-muted", bar: "bg-surface-2" }
            : { word: c.status === "expired" ? "Expired" : "Failed", tone: "text-err", bar: "bg-err" };
  return (
    <div className="tile mb-4 flex flex-wrap items-center gap-x-6 gap-y-3 py-4">
      <span className="flex items-center gap-3">
        <span className={cn("h-8 w-1.5 rounded-full", state.bar)} aria-hidden />
        <span>
          <span className={cn("block text-[15px] font-medium", state.tone)}>HTTPS · {state.word}</span>
          <span className="block text-[12.5px] text-muted">{modeWord[c.mode] ?? c.mode}</span>
        </span>
      </span>
      {c.issuer && (
        <span className="text-[13.5px]">
          <span className="text-muted">Issued by </span>
          {c.issuer}
        </span>
      )}
      {days !== null && (
        <span className="flex items-center gap-2 text-[13.5px]">
          <span className="h-1.5 w-24 overflow-hidden rounded-full bg-surface-2" aria-hidden>
            <span className={cn("block h-full rounded-full", days < 14 ? "bg-err" : "bg-accent")} style={{ width: `${Math.max(3, Math.min(100, (days / 90) * 100))}%` }} />
          </span>
          {days <= 1 ? "Under a day left · renews itself" : `${days} days left`}
        </span>
      )}
      {(c.error || certs?.error) && <span className="w-full text-[13px] text-err">{c.status === "off" ? c.error : certs?.error || c.error}</span>}
      {c.status === "active" && local && (
        <a href={`${API_URL}/v1/tls/local-ca`} className="link ml-auto text-[13px] text-accent">
          Download Ayana’s CA to trust it
        </a>
      )}
    </div>
  );
}
const clock = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });

const noWaf: ApiWafSettings = { mode: "detection", ruleset: "owasp-crs-v4", paranoia: 1, anomaly_threshold: 5, exclusions: [] };

/**
 * The firewall on a live edge: Coraza with the OWASP core rules, its matches and exceptions.
 * The firewall is a step on the site's routes (Topology); this page shows and sets the first
 * one. Its switch is the step's own: off lets traffic through, as on the map.
 */
export function WafLive({ domain }: { domain: Domain }) {
  const raw = domain.raw!;
  const steps = raw.routes.nodes.filter((n) => n.kind === "firewall");
  const step = steps[0];
  const waf = { ...noWaf, ...step?.waf, exclusions: step?.waf?.exclusions ?? [] };
  const on = !!step && !step.state;
  const [events, setEvents] = useState<ApiWafEvent[]>([]);
  const [counts, setCounts] = useState<ApiWafCounts | null>(null);
  const [engineErr, setEngineErr] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [state, setState] = useState<string | null>(null);
  const [allowing, setAllowing] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  const pull = useCallback(
    () =>
      api
        .get<{ events: ApiWafEvent[]; counts: ApiWafCounts; error?: string }>(`/v1/domains/${raw.id}/waf/events?limit=200`)
        .then((r) => {
          setEvents(r.events);
          setCounts(r.counts);
          setEngineErr(r.error ?? null);
          setNow(Date.now());
        })
        .catch(() => {}),
    [raw.id],
  );
  useEffect(() => {
    void pull();
    const t = setInterval(pull, 3000);
    return () => clearInterval(t);
  }, [pull]);

  /** Change the firewall step (its settings, or its switch: "" on, "pass" off). */
  const save = async (next: Partial<ApiWafSettings>, summary: string, state?: ApiStepState) => {
    if (!step) return;
    setState("Saving…");
    try {
      const nodes = raw.routes.nodes.map((n) => {
        if (n.id !== step.id) return n;
        const out: ApiNode = { ...n, waf: { ...waf, ...next } };
        if (state !== undefined) {
          if (state) out.state = state;
          else delete out.state;
        }
        return out;
      });
      const cfg = { ...raw, routes: { ...raw.routes, nodes } };
      await api.put(`/v1/domains/${raw.id}`, { config: cfg, summary });
      await useEdgeData.getState().refresh();
      setState("Live as a new version");
    } catch (e) {
      const err = e as ApiError;
      setState(err.problems?.length ? err.problems.map((p) => p.message).join(" · ") : err.message);
    }
  };

  const ev = events.find((e) => e.id === selected);
  const allowed = (e: ApiWafEvent) => e.rules.every((id) => waf.exclusions.some((x) => x.rule_id === id && e.path.startsWith(x.path)));

  // "Not an attack": every rule that fired stops applying below this path, nowhere else.
  const allow = async (e: ApiWafEvent) => {
    setAllowing(true);
    try {
      for (const id of e.rules) await api.post(`/v1/domains/${raw.id}/waf/exclusions`, { rule_id: id, path: e.path });
      await useEdgeData.getState().refresh();
      setState(`Allowed on ${e.path}`);
    } catch (err) {
      setState((err as ApiError).message);
    } finally {
      setAllowing(false);
    }
  };

  const total = (counts?.blocked ?? 0) + (counts?.logged ?? 0);
  const mix = Object.entries(counts?.by_category ?? {})
    .filter(([, v]) => v > 0)
    .sort((a, b) => b[1] - a[1]);
  const sources = useMemo(() => {
    const m = new Map<string, number>();
    for (const e of events) {
      const k = e.country ? `${e.client_ip} · ${e.country}` : e.client_ip;
      m.set(k, (m.get(k) ?? 0) + 1);
    }
    return [...m.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([name, value]) => ({ name, value }));
  }, [events]);
  const recent = events.filter((e) => now - new Date(e.time).getTime() < WINDOW);

  return (
    <div className="page max-w-[1320px]">
      <h2 className="sr-only">Security</h2>

      <div className="flex flex-wrap items-center justify-between gap-4 pb-6">
        {step ? (
          <label className="flex items-center gap-3">
            <Switch checked={on} label="Firewall on" onChange={(v) => void save({}, `Firewall ${v ? "on" : "off"}`, v ? "" : "pass")} />
            <span className="text-[15px] font-medium">
              {step.state === "block" ? "Firewall off, stopping all traffic" : !on ? "Firewall off, traffic goes through" : waf.mode === "prevention" ? "Blocking attacks" : "Watching only, nobody is blocked"}
              {steps.length > 1 && <span className="ml-2 text-[13px] font-normal text-muted">first of {steps.length} firewall steps</span>}
            </span>
          </label>
        ) : (
          <p className="text-[15px]">
            <span className="font-medium">No firewall on this site.</span>{" "}
            <Link href="/topology" className="link text-accent">
              Add a Firewall step in Topology
            </Link>
          </p>
        )}
        <div className="flex flex-wrap items-center gap-3">
          {state && <span className="text-[13px] text-muted">{state}</span>}
          <div className="seg" role="group" aria-label="Mode">
            {(["detection", "prevention"] as WafMode[]).map((m) => (
              <button key={m} type="button" aria-pressed={waf.mode === m} disabled={!on} onClick={() => void save({ mode: m }, m === "prevention" ? "Firewall → block" : "Firewall → watch")}>
                {m === "detection" ? "Watch" : "Block"}
              </button>
            ))}
          </div>
          <span className="flex items-center gap-2">
            <span className="text-[13px] text-muted">Strictness</span>
            <span className="seg" role="group" aria-label="Strictness (OWASP paranoia level)">
              {([1, 2, 3, 4] as const).map((p) => (
                <button
                  key={p}
                  type="button"
                  title={p === 1 ? "Level 1: few false alarms" : p === 4 ? "Level 4: catches the most, flags real visitors too" : `Level ${p}`}
                  aria-pressed={waf.paranoia === p}
                  disabled={!on}
                  onClick={() => void save({ paranoia: p }, `Firewall strictness ${p}`)}
                >
                  {p}
                </button>
              ))}
            </span>
          </span>
        </div>
      </div>

      <HttpsStrip siteId={raw.id} mode={raw.cert.mode} daysLeft={domain.tls_expires_in_days} />

      {engineErr && <p className="mb-4 rounded-xl bg-err-soft px-4 py-3 text-[13.5px] text-err">The firewall could not start for this site: {engineErr}</p>}

      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-[1fr_1fr_1.2fr_1fr]">
        <StatTile label="Flagged since the edge started" value={fmtInt(total)} data={counts?.hourly} color="var(--ink)" />
        <StatTile label={waf.mode === "prevention" ? "Stopped with 403" : "Would have been stopped"} value={fmtInt(counts?.blocked ?? 0)} color="var(--err)">
          <p className="text-[12.5px] text-muted">{fmtInt(counts?.logged ?? 0)} seen and let through</p>
        </StatTile>
        <Tile title="What they tried">
          {total ? (
            <Donut parts={mix.map(([k, v]) => ({ name: cats[k]?.word ?? k, value: v, color: cats[k]?.color ?? "var(--faint)" }))} center={`${Math.round((mix[0][1] / total) * 100)}%`} sub={cats[mix[0][0]]?.word} size={120} />
          ) : (
            <p className="py-6 text-muted">Nothing matched since the edge started.</p>
          )}
        </Tile>
        <Tile title="Who sent them">{sources.length ? <BarList items={sources} color="var(--err)" format={fmtInt} /> : <p className="py-6 text-muted">No one yet.</p>}</Tile>
      </div>

      {/* matches on a time strip: click one to open the rule debugger */}
      <Tile title="Matches in the last 30 minutes" className="mt-4">
        <div className="relative mt-2 h-20">
          <span aria-hidden className="absolute inset-x-0 top-1/2 h-px bg-line-strong" />
          {recent.map((e) => (
            <button
              key={e.id}
              type="button"
              onClick={() => setSelected(e.id)}
              aria-label={`${e.rule_msg} on ${e.path}`}
              className="tip absolute top-1/2 grid h-14 w-5 -translate-x-1/2 -translate-y-1/2 place-items-center"
              style={{ left: `${100 - ((now - new Date(e.time).getTime()) / WINDOW) * 100}%` }}
            >
              <span className={cn("block h-12 w-[5px] rounded-full transition-transform duration-150 hover:scale-y-110", e.action !== "blocked" && "opacity-40")} style={{ background: cats[e.category]?.color }} />
              <span className="tip__body">
                {cats[e.category]?.word} · {e.path}
              </span>
            </button>
          ))}
          {recent.length === 0 && <p className="absolute inset-0 grid place-items-center text-muted">Nothing matched</p>}
        </div>
        <div className="num flex justify-between text-[12px] text-faint">
          <span>−30 min</span>
          <span>−15 min</span>
          <span>now</span>
        </div>
      </Tile>

      <div className="mt-4 grid gap-4 lg:grid-cols-[1.6fr_1fr]">
        <Tile title={`Latest matches · ${events.length}`}>
          {events.length === 0 ? (
            <p className="py-6 text-muted">Requests that look like attacks show up here, with what triggered the rule.</p>
          ) : (
            <ul className="-mx-2 flex flex-col">
              {events.slice(0, 12).map((e) => (
                <li key={e.id}>
                  <button type="button" onClick={() => setSelected(e.id)} className="grid w-full grid-cols-[64px_minmax(0,1fr)_auto] items-center gap-3 rounded-lg px-2 py-2 text-left transition-colors hover:bg-surface">
                    <span className="num text-[12.5px] text-muted">{clock(e.time).slice(0, 5)}</span>
                    <span className="min-w-0">
                      <span className="block truncate text-[13.5px]">
                        <span className="mr-2 text-[12px] font-medium text-muted">{e.method}</span>
                        {e.path}
                      </span>
                      <span className="block truncate text-[12px] text-muted">{e.rule_msg}</span>
                    </span>
                    <span className={cn("rounded-full px-2.5 py-0.5 text-[12px] font-medium", e.action === "blocked" ? "bg-err-soft text-err" : "bg-surface-2 text-ink-2")}>
                      {e.action === "blocked" ? "Stopped" : "Seen"}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </Tile>

        <Tile title={`Exceptions · ${waf.exclusions.length}`}>
          {waf.exclusions.length === 0 ? (
            <p className="py-6 text-muted">
              Only the OWASP core rules run here, at strictness {waf.paranoia}. When a real request gets flagged, open it and allow it on its path.
            </p>
          ) : (
            <ul className="flex flex-col">
              {waf.exclusions.map((x, i) => (
                <li key={`${x.rule_id}${x.path}`} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 border-b border-line py-2.5 last:border-0">
                  <span className="min-w-0">
                    <span className="block font-medium">Rule {x.rule_id}</span>
                    <span className="block truncate text-[13px] text-muted">off below {x.path}</span>
                  </span>
                  <button
                    type="button"
                    aria-label={`Remove the exception for rule ${x.rule_id} on ${x.path}`}
                    className="btn btn--quiet size-9 px-0 text-muted"
                    onClick={() => void save({ exclusions: waf.exclusions.filter((_, j) => j !== i) }, `Firewall: rule ${x.rule_id} back on ${x.path}`)}
                  >
                    <Trash2 size={15} />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </Tile>
      </div>

      <Modal
        open={!!ev}
        onClose={() => setSelected(null)}
        title={ev ? (cats[ev.category]?.word ?? ev.category) : ""}
        sub={ev ? `${ev.host}${ev.path} · ${ev.client_ip}${ev.country ? ` (${ev.country})` : ""} · ${clock(ev.time)} · ray ${ev.ray_id}` : undefined}
        footer={
          ev &&
          (allowed(ev) ? (
            <p className="flex items-center gap-2 text-ok">
              <Check size={16} /> Allowed on {ev.path}
            </p>
          ) : (
            <button type="button" className="btn btn--primary" disabled={allowing} onClick={() => void allow(ev)}>
              <ShieldCheck size={16} /> {allowing ? "Allowing…" : `Not an attack · allow on ${ev.path} only`}
            </button>
          ))
        }
      >
        {ev && (
          <div className="flex flex-col gap-6">
            <div>
              <p className="label mb-2">What matched · {ev.variable || "request"}</p>
              <pre className="code code--err whitespace-pre-wrap break-all">
                {ev.payload.slice(0, ev.match.start)}
                <mark className="bg-err-soft text-err">{ev.payload.slice(ev.match.start, ev.match.end)}</mark>
                {ev.payload.slice(ev.match.end)}
              </pre>
            </div>
            <dl className="grid grid-cols-[110px_minmax(0,1fr)] gap-y-3 text-[14px]">
              <dt className="text-muted">Rule</dt>
              <dd>
                {ev.rule_id} · {ev.rule_msg}
              </dd>
              <dt className="text-muted">Outcome</dt>
              <dd className={ev.action === "blocked" ? "text-err" : undefined}>{ev.action === "blocked" ? "Stopped with 403" : "Let through (watching)"}</dd>
              {ev.rules.length > 1 && (
                <>
                  <dt className="text-muted">Also fired</dt>
                  <dd className="num">{ev.rules.slice(1).join(", ")}</dd>
                </>
              )}
            </dl>
            <p className="text-[13px] text-muted">Allowing switches these rules off for {ev.path} and below. Every other path stays protected, and the change is a new version you can roll back.</p>
          </div>
        )}
      </Modal>
    </div>
  );
}
