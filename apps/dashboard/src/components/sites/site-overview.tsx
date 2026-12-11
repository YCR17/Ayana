"use client";

import { useContext, useEffect, useMemo, useState } from "react";
import { Link } from "@/lib/nav";
import { ArrowRight, Check, Cloud, Globe, Lock, Network, Pencil, Server, Users, Waypoints, type LucideIcon } from "lucide-react";
import type { Domain, PipelineSlotId } from "@/lib/types";
import type { ApiDomain, ApiNode } from "@/lib/api-types";
import { EditSite } from "@/components/sites/edit-site";
import { api, apiEnabled, type ApiError } from "@/lib/api";
import { useEdgeData } from "@/lib/edge-data";
import { toApiPipeline } from "@/lib/adapt";
import { addressKind, addressWord, ANY_HOST } from "@/lib/site-address";
import { cn, fmtMs, fmtPct, fmtRps } from "@/lib/format";
import { StatTile } from "@/components/charts/kit";
import { createEditorStore, EditorContext, useEditor } from "@/components/topology/store";
import { SlotPanel } from "@/components/topology/slot-panel";
import { ModalFrame } from "@/components/ui/modal";
import { analyse, guardsAsSteps, httpsOn, routeSteps, stepFamily, stepLabel } from "@/components/edge-topology/model";
import { familyTone, stepIcon } from "@/components/edge-topology/panels";

const access: Record<string, { icon: LucideIcon; word: string; hop: string }> = {
  tunnel: { icon: Cloud, word: "Through a tunnel", hop: "Tunnel" },
  direct: { icon: Globe, word: "From the internet", hop: "Internet" },
  local: { icon: Network, word: "On this network", hop: "Network" },
};

/** The site's HTTPS step when it is on: a click opens its settings here too. */
function HttpsTile() {
  const tls = useEditor((s) => s.pipeline.tls);
  const select = useEditor((s) => s.select);
  const open = useEditor((s) => s.selection?.type === "slot" && s.selection.id === "tls");
  return (
    <button
      type="button"
      onClick={() => select({ type: "slot", id: "tls" })}
      aria-expanded={open}
      className="group flex min-w-0 flex-col items-start gap-3 rounded-2xl bg-ink p-4 text-left text-white transition-transform duration-150 hover:-translate-y-0.5 active:translate-y-0"
    >
      <span className="grid size-9 place-items-center rounded-xl bg-white/12">
        <Lock size={17} strokeWidth={1.7} />
      </span>
      <span className="min-w-0">
        <span className="block text-[14px] font-medium">HTTPS</span>
        <span className="block truncate text-[12.5px] text-white/65">{`TLS ${tls.min_version}+${tls.force_https ? " · forced" : ""}`}</span>
      </span>
    </button>
  );
}

/** One step of the site's routes, as it is on the map: its colour, its name, and whether it is switched off. */
function StepTile({ node, siteId }: { node: ApiNode; siteId: string }) {
  const tone = familyTone[stepFamily(node.kind)];
  const Icon = stepIcon[node.kind] ?? stepIcon.splitter;
  const state = node.state ?? "";
  const caption = state === "pass" ? "Off · lets traffic through" : state === "block" ? "Off · stops traffic" : tone.word;
  return (
    <Link
      href={`/topology?site=${siteId}`}
      title={`${stepLabel(node)}: open it in Topology`}
      className={cn(
        "group flex min-w-0 flex-col items-start gap-3 rounded-2xl bg-bg p-4 text-left shadow-[inset_0_0_0_1px_var(--line-strong)] transition-[box-shadow,transform] duration-150 hover:-translate-y-0.5 hover:shadow-[inset_0_0_0_1px_var(--ink)] active:translate-y-0",
        state && "opacity-70",
      )}
    >
      <span className={cn("grid size-9 place-items-center rounded-xl", tone.tile, state && "opacity-60")}>
        <Icon size={17} strokeWidth={1.7} />
      </span>
      <span className="min-w-0 max-w-full">
        <span className={cn("block truncate text-[14px] font-medium", state === "pass" && "line-through decoration-faint")}>{stepLabel(node)}</span>
        <span className={cn("block truncate text-[12.5px]", state === "block" ? "text-err" : "text-muted")}>{caption}</span>
      </span>
    </Link>
  );
}

function Hop({ icon: Icon, word, dark }: { icon: LucideIcon; word: string; dark?: boolean }) {
  return (
    <span className="flex shrink-0 flex-col items-center gap-2">
      <span className={cn("grid size-11 place-items-center rounded-xl", dark ? "bg-accent text-white" : "bg-surface text-ink-2")}>
        <Icon size={19} strokeWidth={1.6} />
      </span>
      <span className="text-[12px] text-muted">{word}</span>
    </span>
  );
}

const Wire = () => <span aria-hidden className="mx-1 mb-6 h-px min-w-6 flex-1 border-t border-dashed border-line-strong" />;

function SettingsDrawer() {
  const selection = useEditor((s) => s.selection);
  const select = useEditor((s) => s.select);
  const id = selection?.type === "slot" ? (selection.id as PipelineSlotId) : null;
  // A modal in the middle of the screen (it has its own header and close button); Escape and
  // the backdrop close it too.
  return (
    <ModalFrame open={!!id} onClose={() => select(null)} label="Check settings">
      {id && <SlotPanel id={id} />}
    </ModalFrame>
  );
}

function SaveBar() {
  const changes = useEditor((s) => s.changes);
  const discard = useEditor((s) => s.discard);
  const apply = useEditor((s) => s.apply);
  const store = useContext(EditorContext)!;
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [problems, setProblems] = useState<string[]>([]);

  const save = async () => {
    const st = store.getState();
    setProblems([]);
    if (!(apiEnabled && st.domain.raw)) {
      apply();
      setToast("Saved");
      setTimeout(() => setToast(null), 2500);
      return;
    }
    setBusy(true);
    try {
      // Only the checks change here; routes are edited in Topology.
      const config = { ...st.domain.raw, pipeline: toApiPipeline(st.pipeline) };
      const saved = await api.put<{ version: number }>(`/v1/domains/${st.domain.id}`, { config, summary: st.changes.join("; ").slice(0, 240) });
      apply();
      setToast(`Live as v${saved.version}`);
      setTimeout(() => setToast(null), 2500);
      void useEdgeData.getState().refresh();
    } catch (e) {
      const err = e as ApiError;
      setProblems(err.problems?.length ? err.problems.map((p) => p.message) : [err.message]);
    } finally {
      setBusy(false);
    }
  };

  const visible = changes.length > 0 || toast;
  return (
    <div className={cn("fixed bottom-6 left-1/2 z-50 -translate-x-1/2 transition-[opacity,transform] duration-200", visible ? "opacity-100" : "pointer-events-none translate-y-2 opacity-0")}>
      <div className="relative flex items-center gap-4 rounded-full bg-ink py-1.5 pr-1.5 pl-5 text-[14px] whitespace-nowrap text-white shadow-[0_12px_32px_rgba(17,17,17,0.2)]">
        {toast && !changes.length ? (
          <span className="flex items-center gap-2 py-1.5 pr-3.5">
            <Check size={15} /> {toast}
          </span>
        ) : (
          <>
            <span>
              {changes.length} {changes.length === 1 ? "change" : "changes"}
            </span>
            <button type="button" onClick={discard} className="text-white/60 transition-colors hover:text-white">
              Discard
            </button>
            <button type="button" disabled={busy} aria-busy={busy} onClick={() => void save()} className="btn btn--accent h-8 rounded-full">
              {busy ? "Saving…" : "Save"}
            </button>
            {problems.length > 0 && (
              <ul role="alert" className="absolute bottom-12 left-0 w-[340px] rounded-xl border border-err/30 bg-bg px-4 py-3 text-[13px] whitespace-normal text-err">
                {problems.map((p, i) => (
                  <li key={i}>· {p}</li>
                ))}
              </ul>
            )}
          </>
        )}
      </div>
    </div>
  );
}

/**
 * Where this site's traffic ends up, read from its routes (the same way the map does), so what
 * the page says matches what was cabled in Topology.
 */
function useDestinations(d: Domain) {
  const services = useEdgeData((s) => s.services);
  return useMemo(() => {
    if (d.raw) {
      const { targets, links } = analyse({ sites: [d.raw], services });
      return links.map((l) => {
        const t = targets.get(l.target)!;
        return { key: l.id, label: t.label, sub: t.sub, share: l.match ? `if ${l.match}` : l.shadow ? `copy ${Math.round(l.share * 100)}%` : `${Math.round(l.share * 100)}%`, pct: l.match ? 0 : l.share, down: t.health === "down" };
      });
    }
    return d.upstreams.map((u) => ({ key: u.id, label: u.id, sub: u.target.replace(/^https?:\/\//, ""), share: `${u.weight}%`, pct: u.weight / 100, down: false }));
  }, [d, services]);
}

function Destinations({ d }: { d: Domain }) {
  const rows = useDestinations(d);

  if (rows.length === 0) return <p className="text-[13.5px] text-muted">No route yet: visitors see the placeholder page.</p>;
  return (
    <ul className="flex flex-col gap-2">
      {rows.map((r) => (
        <li key={r.key} className="flex items-center gap-3">
          <span className={cn("grid size-9 shrink-0 place-items-center rounded-full", r.down ? "bg-err text-white" : "bg-ink text-white")}>
            <Server size={15} strokeWidth={1.7} />
          </span>
          <span className="min-w-0 flex-1">
            <span className="flex items-baseline justify-between gap-2">
              <span className={cn("truncate text-[14px] font-medium", r.down && "text-err")}>{r.label}</span>
              <span className="num shrink-0 text-[12.5px] text-ink-2">{r.share}</span>
            </span>
            <span className="mt-1 block h-1.5 overflow-hidden rounded-full bg-surface-2">
              <span className="block h-full rounded-full bg-accent" style={{ width: `${Math.max(2, r.pct * 100)}%` }} />
            </span>
          </span>
        </li>
      ))}
    </ul>
  );
}

function Overview({ d }: { d: Domain }) {
  const [editing, setEditing] = useState(false);
  // Settings changed on a step and not saved yet would be written over the edit, or it over them.
  const dirty = useEditor((s) => s.changes.length > 0);
  const acc = access[d.raw?.access ?? "direct"] ?? access.direct;
  const kind = addressKind(d.host);
  const err = d.stats.error_pct >= 2;
  const destinations = useDestinations(d);
  // The steps in the routes, the checks that used to be fixed cards among them.
  const secure = d.raw ? httpsOn(guardsAsSteps(d.raw)) : true;
  // An HTTPS step that is on has its own tile; any other step shows as it is, off or not.
  const steps = useMemo(() => (d.raw ? routeSteps(guardsAsSteps(d.raw)).filter((n) => !(n.kind === "https" && secure)) : []), [d.raw, secure]);
  const facts: [string, React.ReactNode][] = [
    ["Address", d.raw?.host === ANY_HOST ? "Every host not on the list" : kind ? addressWord[kind] : "—"],
    ["Reached", acc.word],
    ["Also answers", d.raw?.aliases?.length ? d.raw.aliases.join(", ") : "Nothing else"],
    ["Certificate", d.raw ? ({ auto: "Let’s Encrypt", wildcard: "Wildcard via DNS", upload: "Your own", none: d.raw.access === "tunnel" ? "Handled by the tunnel" : "None" }[secure || d.raw.access === "tunnel" ? d.raw.cert.mode : "none"] ?? d.raw.cert.mode) : "Let’s Encrypt"],
    ["Version", d.version ? `v${d.version}` : "Sample"],
  ];

  return (
    <div className="page max-w-[1320px]">
      {/* The way a request travels, with every check on it */}
      <section aria-label="Request path" className="tile">
        <div className="flex items-center justify-between gap-4">
          <h2 className="text-[15px] font-medium">How a visit travels</h2>
          <Link href={`/topology?site=${d.id}`} className="btn btn--secondary btn--sm">
            <Waypoints size={14} /> Open in Topology
          </Link>
        </div>
        <div className="mt-6 flex items-end overflow-x-auto pb-1">
          <Hop icon={Users} word="Visitors" />
          <Wire />
          <Hop icon={acc.icon} word={acc.hop} />
          <Wire />
          <Hop icon={Waypoints} word="Ayana" dark />
          <Wire />
          <Hop icon={Server} word={`${destinations.length} ${destinations.length === 1 ? "destination" : "destinations"}`} />
        </div>
        <div className="mt-6 grid grid-cols-[repeat(auto-fill,minmax(168px,1fr))] gap-3">
          {secure && <HttpsTile />}
          {steps.map((n) => (
            <StepTile key={n.id} node={n} siteId={d.id} />
          ))}
        </div>
        {steps.length === 0 && !secure && (
          <p className="mt-4 text-[13.5px] text-muted">
            No steps on its routes yet: every visit goes straight to the destinations.{" "}
            <Link href={`/topology?site=${d.id}`} className="link text-accent">
              Add some in Topology
            </Link>
          </p>
        )}
      </section>

      <section aria-label="Traffic" className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-3">
        <StatTile label="Requests per second" value={fmtRps(d.stats.rps)} data={d.stats.series} />
        <StatTile label="p95" value={fmtMs(d.stats.p95_ms)} color="var(--ink)" />
        <StatTile label="Server errors" value={fmtPct(d.stats.error_pct)} color={err ? "var(--err)" : "var(--ink)"} />
      </section>
      {apiEnabled && !d.stats.series.some((v) => v > 0) && (
        <p className="mt-3 text-[13px] text-muted">
          No requests in the last minute. They show up here as soon as one {d.raw?.host === ANY_HOST ? "for a host not on the list reaches the edge" : `reaches ${d.host} through the edge`}; if you sent some and nothing appears, check the DNS or tunnel that should lead here.
        </p>
      )}

      <div className="mt-4 grid gap-4 lg:grid-cols-[1.4fr_1fr]">
        <section className="tile" aria-label="Destinations">
          <div className="mb-5 flex items-center justify-between gap-4">
            <h2 className="text-[15px] font-medium">Where traffic goes</h2>
            <Link href={`/topology?site=${d.id}`} className="link inline-flex items-center gap-1 text-[13px] text-muted">
              Change in Topology <ArrowRight size={13} />
            </Link>
          </div>
          <Destinations d={d} />
        </section>
        <section className="tile" aria-label="Address">
          <div className="mb-4 flex items-center justify-between gap-4">
            <h2 className="text-[15px] font-medium">Address</h2>
            {d.raw && d.raw.host !== ANY_HOST && (
              <button type="button" className="btn btn--secondary btn--sm" disabled={dirty} title={dirty ? "Save or discard your changes first" : undefined} onClick={() => setEditing(true)}>
                <Pencil size={14} /> Edit
              </button>
            )}
          </div>
          <dl className="flex flex-col gap-3 text-[13.5px]">
            {facts.map(([k, v]) => (
              <div key={k} className="grid grid-cols-[110px_minmax(0,1fr)] gap-3">
                <dt className="text-muted">{k}</dt>
                <dd className="break-words">{v}</dd>
              </div>
            ))}
          </dl>
        </section>
      </div>
      {editing && d.raw && <EditAddress site={d.raw} onClose={() => setEditing(false)} />}
    </div>
  );
}

/** The edit dialog on the site's own page: saved at once, as the site's next version. */
function EditAddress({ site, onClose }: { site: ApiDomain; onClose: () => void }) {
  const sites = useEdgeData((s) => s.domains);
  const save = async (next: ApiDomain) => {
    await api.put(`/v1/domains/${site.id}`, { config: next, summary: next.host === site.host ? "Site settings" : `Address: ${site.host} → ${next.host}` });
    await useEdgeData.getState().refresh();
  };
  return <EditSite site={site} others={sites.filter((s) => s.id !== site.id)} onClose={onClose} onSave={save} />;
}

/** The site page: its path, its checks (edited in place) and where its traffic goes. */
export function SiteOverview({ domain }: { domain: Domain }) {
  const services = useEdgeData((s) => s.services);
  const [store] = useState(() => createEditorStore(domain, services));

  // Follow newer versions from the edge, never over unsaved changes.
  useEffect(() => {
    const st = store.getState();
    if (domain.raw && st.changes.length === 0 && domain.raw.updated_at !== st.domain.raw?.updated_at) st.reset(domain, services);
  }, [domain, services, store]);

  return (
    <EditorContext.Provider value={store}>
      <Overview d={domain} />
      <SettingsDrawer />
      <SaveBar />
    </EditorContext.Provider>
  );
}
