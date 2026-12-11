"use client";

import { useEffect, useMemo, useState } from "react";
import { Link } from "@/lib/nav";
import { Laptop, Loader2, Plus, Server, X } from "lucide-react";
import { api, apiEnabled, type ApiError } from "@/lib/api";
import type { ApiDomain } from "@/lib/api-types";
import { useEdgeData } from "@/lib/edge-data";
import { siteName } from "@/lib/site-address";
import { domains as sampleDomains, tunnels as sampleTunnels } from "@/lib/mock";
import { useSystem, type SystemInfo } from "@/lib/system";
import { fmtInt } from "@/lib/format";
import { Modal } from "@/components/ui/modal";
import { StatTile, Tile } from "@/components/charts/kit";

/**
 * A site's route reaching a local tunnel. Straight from the site, everything goes there; behind a
 * header match (header and value set), only requests that carry it. `wired` says the route
 * really reaches the step, so requests can arrive.
 */
type Step = { siteId: string; host: string; header: string; value: string; tunnel: string; wired: boolean };
/** A tunnel connected right now (GET /v1/tunnels). */
type Linked = { id: string; who: string; remote: string; since: string; requests: number };

function stepsOf(domains: ApiDomain[]): Step[] {
  return domains.flatMap((d) => {
    const byId = new Map(d.routes.nodes.map((n) => [n.id, n]));
    const router = d.routes.nodes.find((n) => n.kind === "router");
    const reached = new Set<string>();
    const go = (id: string) => {
      if (reached.has(id)) return;
      reached.add(id);
      for (const e of d.routes.edges) if (e.from === id) go(e.to);
    };
    if (router) go(router.id);
    return d.routes.nodes
      .filter((n) => n.kind === "tunnel" && n.tunnel_id)
      .map((n) => {
        const match = d.routes.edges.map((e) => (e.to === n.id ? byId.get(e.from) : undefined)).find((m) => m?.kind === "match");
        return { siteId: d.id, host: siteName(d.host), header: match?.header || "", value: match?.value ?? "", tunnel: n.tunnel_id!.toLowerCase(), wired: reached.has(n.id) };
      });
  });
}

const sampleSteps: Step[] = sampleDomains.flatMap((d) =>
  (d.dev_overrides ?? []).map((o) => ({ siteId: d.id, host: siteName(d.host), header: o.header, value: o.value, tunnel: o.tunnel_id, wired: true })),
);
const sampleLinked: Linked[] = sampleTunnels.map((t, i) => ({ id: t.id, who: t.developer, remote: "198.51.100.7:52114", since: new Date(Date.now() - (i + 1) * 1_800_000).toISOString(), requests: 120 * (i + 1) }));

function ago(iso: string): string {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
  return `${Math.floor(s / 86400)} days`;
}

/**
 * Where ayana link dials: the edge's plain-HTTP visitor port as it was started. Plain HTTP,
 * because the connecting machine doesn't trust certificates from Ayana's own CA for local names.
 */
function edgeAddr(sys: SystemInfo | null): string {
  const http = sys?.config.http ?? "";
  if (!http) return "EDGE_ADDRESS";
  return http.startsWith(":") ? `127.0.0.1${http}` : http;
}

/** Only requests that carry the Match step's header (or a cookie of that name) take the tunnel. */
function HowToSend({ step }: { step: Step }) {
  const cookie = `document.cookie = "${step.header}=${step.value}; path=/"`;
  if (!step.header)
    return <p className="text-[13px] text-muted">{step.host} sends its traffic straight to this tunnel: open the site and the answers come from the app behind it.</p>;
  return (
    <div className="flex flex-col gap-2 text-[13px] text-muted">
      <p>
        Only requests to {step.host} that carry <span className="font-mono text-[12.5px] text-ink">{step.header}: {step.value}</span> go through the tunnel; everything else keeps the normal route.
      </p>
      <p>In a browser, set it as a cookie once, from the console on {step.host}:</p>
      <pre className="code whitespace-pre-wrap break-all">{cookie}</pre>
    </div>
  );
}

function NotWired() {
  return (
    <p className="text-[13px] text-warn">
      No site’s route reaches this tunnel yet, so no request can arrive. In{" "}
      <Link href="/topology" className="underline underline-offset-2">
        Topology
      </Link>
      , draw a cable from a site to the tunnel (or right-click the site → Send to a tunnel), then save.
    </p>
  );
}

function LinkDrawer({ open, onClose, steps, pick, sys }: { open: boolean; onClose: () => void; steps: Step[]; pick: string; sys: SystemInfo | null }) {
  const [tunnel, setTunnel] = useState(pick || steps[0]?.tunnel || "tun_dev");
  const [port, setPort] = useState("3000");
  const id = tunnel.trim().toLowerCase();
  const valid = /^[a-z0-9._-]{3,64}$/.test(id);
  const step = steps.find((s) => s.tunnel === id);
  const cmd = `ayana link -edge ${edgeAddr(sys)} -token YOUR_TOKEN -tunnel ${valid ? id : "TUNNEL_ID"} -port ${Number(port) || 3000}`;
  const known = [...new Set(steps.map((s) => s.tunnel))];

  return (
    <Modal open={open} onClose={onClose} title="Connect a tunnel" sub="Name a tunnel and run one command where your app runs. Sites you send to that tunnel in Topology are answered by that app.">
        <div className="flex flex-col gap-6">
          <div className="grid grid-cols-[1fr_120px] gap-3">
            <div className="field">
              <label htmlFor="tun-id">Tunnel id</label>
              <input id="tun-id" className="input" list="tun-known" value={tunnel} aria-invalid={!valid} onChange={(e) => setTunnel(e.target.value)} placeholder="tun_dev" autoComplete="off" />
              <datalist id="tun-known">
                {known.map((k) => (
                  <option key={k} value={k} />
                ))}
              </datalist>
              {!valid && <p className="text-[13px] text-err">3 to 64 lowercase letters, digits, dots, dashes or underscores</p>}
            </div>
            <div className="field">
              <label htmlFor="tun-port">Local port</label>
              <input id="tun-port" className="input num" inputMode="numeric" value={port} onChange={(e) => setPort(e.target.value)} />
            </div>
          </div>
          <div>
            <p className="label mb-2">Run this where your app runs</p>
            <pre className="code whitespace-pre-wrap break-all">{cmd}</pre>
            <p className="mt-2 text-[13px] text-muted">
              Replace YOUR_TOKEN with a personal API token from{" "}
              <Link href="/profile" className="underline underline-offset-2 hover:text-ink">
                Profile
              </Link>
              . The tunnel shows up here as soon as it connects.
            </p>
          </div>
          {valid && (!step || !step.wired) && <NotWired />}
          {step?.wired && <HowToSend step={step} />}
        </div>
    </Modal>
  );
}

export function TunnelsView() {
  const live = apiEnabled;
  const domains = useEdgeData((s) => s.domains);
  const { data: sys } = useSystem();
  const steps = useMemo(() => (live ? stepsOf(domains) : sampleSteps), [live, domains]);
  const [linked, setLinked] = useState<Linked[]>(live ? [] : sampleLinked);
  const [loaded, setLoaded] = useState(!live);
  const [error, setError] = useState<string | null>(null);
  const [closing, setClosing] = useState<string | null>(null);
  const [drawer, setDrawer] = useState<{ open: boolean; pick: string }>({ open: false, pick: "" });

  useEffect(() => {
    if (!live) return;
    let gone = false;
    const load = () =>
      api
        .get<Linked[]>("/v1/tunnels")
        .then((l) => !gone && (setLinked(l), setError(null)))
        .catch((e: ApiError) => !gone && setError(e.message))
        .finally(() => !gone && setLoaded(true));
    void load();
    const t = setInterval(load, 5000);
    return () => {
      gone = true;
      clearInterval(t);
    };
  }, [live]);

  const close = async (id: string) => {
    setClosing(id);
    try {
      if (live) await api.del(`/v1/tunnels/${encodeURIComponent(id)}`);
      setLinked((l) => l.filter((x) => x.id !== id));
    } catch (e) {
      setError((e as ApiError).message);
    } finally {
      setClosing(null);
    }
  };

  // One row per tunnel id: connected tunnels first, then steps still waiting for one.
  const rows = useMemo(() => {
    const ids = [...linked.map((l) => l.id), ...steps.map((s) => s.tunnel).filter((t) => !linked.some((l) => l.id === t))];
    return [...new Set(ids)].map((id) => ({ id, link: linked.find((l) => l.id === id), steps: steps.filter((s) => s.tunnel === id) }));
  }, [linked, steps]);

  return (
    <div className="page max-w-[1320px]">
      <header className="flex flex-wrap items-end justify-between gap-4 pb-8">
        <div>
          <h1 className="text-h1">Tunnels</h1>
          {!live && <p className="mt-1 text-[13.5px] text-muted">Sample data: this dashboard is not connected to an edge.</p>}
        </div>
        <button type="button" className="btn btn--primary" onClick={() => setDrawer({ open: true, pick: "" })}>
          <Plus size={16} /> Connect a tunnel
        </button>
      </header>

      {error && <p className="mb-4 rounded-xl bg-err-soft px-4 py-3 text-[13.5px] text-err">{error}</p>}

      <div className="grid gap-4 sm:grid-cols-3">
        <StatTile label="Tunnels connected" value={linked.length} />
        <StatTile label="Requests through tunnels" value={fmtInt(linked.reduce((a, t) => a + t.requests, 0))} />
        <StatTile label="Sites with a tunnel step" value={new Set(steps.map((s) => s.siteId)).size} />
      </div>

      {loaded && rows.length === 0 && (
        <div className="mt-10 flex flex-col items-center gap-3 py-10 text-center">
          <span className="flex items-center gap-4 text-muted">
            <Laptop size={34} strokeWidth={1.2} />
            <span className="h-px w-24 border-t border-dashed border-line-strong" />
            <Server size={34} strokeWidth={1.2} />
          </span>
          <p className="text-[15px] font-medium">No tunnels yet</p>
          <p className="max-w-[420px] text-[13.5px] text-muted">Connect a tunnel with ayana link, then send a site to it in Topology.</p>
          <Link href="/topology" className="btn btn--secondary btn--sm">
            Open Topology
          </Link>
        </div>
      )}
      {!loaded && (
        <p className="mt-8 flex items-center gap-2 text-[13.5px] text-muted">
          <Loader2 size={14} className="animate-spin" /> Reading the edge…
        </p>
      )}

      <ul className="mt-4 grid gap-4 md:grid-cols-2">
        {rows.map(({ id, link, steps: on }) => {
          const name = link?.who || on[0]?.value || id;
          return (
            <li key={id}>
              <Tile
                title={
                  <span className="flex items-center gap-2.5">
                    <span className="grid size-8 place-items-center rounded-full bg-ink text-[12px] font-medium text-white uppercase">{name[0]}</span>
                    <span className="min-w-0">
                      <span className="block truncate">{name}</span>
                      <span className="block truncate font-mono text-[11.5px] font-normal text-muted">{id}</span>
                    </span>
                  </span>
                }
                action={
                  link ? (
                    <button type="button" aria-label={`Disconnect tunnel ${id}`} title="Disconnect" disabled={closing === id} className="btn btn--quiet size-9 px-0 text-muted" onClick={() => void close(id)}>
                      {closing === id ? <Loader2 size={16} className="animate-spin" /> : <X size={16} />}
                    </button>
                  ) : (
                    <button type="button" className="btn btn--secondary btn--sm" onClick={() => setDrawer({ open: true, pick: id })}>
                      Link
                    </button>
                  )
                }
                className="h-full"
              >
                <div className="grid grid-cols-[auto_1fr_auto] items-center gap-4 py-2">
                  <Laptop size={30} strokeWidth={1.3} className={link ? "" : "text-muted"} />
                  <span className="relative h-0.5 rounded-full" style={link ? { background: "var(--accent)" } : { borderTop: "2px dashed var(--line-strong)" }}>
                    <span className="absolute -top-3 left-1/2 max-w-full -translate-x-1/2 truncate rounded-full bg-surface px-2 text-[12px] text-accent">
                      {!on[0] ? "linked, no step uses it" : !on[0].wired ? "not wired in Topology" : !link ? "waiting for ayana link" : on[0].header ? `${on[0].header}: ${on[0].value}` : "all traffic"}
                    </span>
                  </span>
                  <span className="flex flex-col items-center gap-1.5">
                    <Server size={30} strokeWidth={1.3} className="text-ink-2" />
                  </span>
                </div>
                <dl className="mt-4 grid grid-cols-2 gap-3 text-[12.5px]">
                  <div className="min-w-0">
                    <dt className="text-muted">Site</dt>
                    <dd className="truncate">{on.length ? on.map((s) => s.host).join(", ") : "None"}</dd>
                  </div>
                  <div className="min-w-0">
                    <dt className="text-muted">{link ? "Linked for" : "Status"}</dt>
                    <dd className="truncate">{link ? `${ago(link.since)} · ${fmtInt(link.requests)} requests` : "Not connected"}</dd>
                  </div>
                  {link && (
                    <div className="col-span-2 min-w-0">
                      <dt className="text-muted">From</dt>
                      <dd className="truncate font-mono text-[11.5px]">{link.remote}</dd>
                    </div>
                  )}
                </dl>
              </Tile>
            </li>
          );
        })}
      </ul>

      <LinkDrawer key={drawer.pick} open={drawer.open} pick={drawer.pick} steps={steps} sys={sys} onClose={() => setDrawer((x) => ({ ...x, open: false }))} />
    </div>
  );
}
