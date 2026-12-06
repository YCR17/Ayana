"use client";

import { Link } from "@/lib/nav";
import { activity, containerLoad, containers, hours, series, services as sampleServices, traffic24h } from "@/lib/mock";
import { features } from "@/lib/features";
import { apiEnabled } from "@/lib/api";
import { useEdgeData, useUiDomains } from "@/lib/edge-data";
import { useServices } from "@/lib/services-store";
import { cn, fmtInt } from "@/lib/format";
import { EdgeMap } from "@/components/overview/edge-map";
import { BarList, Donut, StackedArea, StatTile, Tile } from "@/components/charts/kit";
import { AddDomainButton } from "@/components/domains/add-domain";

const kindTone: Record<string, string> = {
  deploy: "bg-ink",
  circuit: "bg-warn",
  waf: "bg-accent",
  tunnel: "bg-ok",
  rollback: "bg-err",
};
const kindWord: Record<string, string> = { deploy: "Route", circuit: "Breaker", waf: "Firewall", tunnel: "Tunnel", rollback: "Rollback" };

const healthWord: Record<string, string> = { healthy: "Healthy", degraded: "Cut off", down: "Down", draining: "Draining", unknown: "Checking" };

export default function OverviewPage() {
  const { domains } = useUiDomains();
  const raw = useEdgeData((s) => s.domains);
  const services = useServices((s) => s.items);
  const live = apiEnabled;

  const totalRps = domains.reduce((a, d) => a + d.stats.rps, 0);
  const weightedErr = totalRps ? domains.reduce((a, d) => a + d.stats.error_pct * d.stats.rps, 0) / totalRps : 0;
  const p95 = domains.length ? Math.max(...domains.map((d) => d.stats.p95_ms)) : 0;
  const blocked = domains.reduce((a, d) => a + d.waf_blocked_24h, 0);
  const len = Math.max(2, ...domains.map((d) => d.stats.series.length));
  const edgeSeries = Array.from({ length: len }, (_, i) => domains.reduce((a, d) => a + (d.stats.series[i] ?? 0), 0));
  const healthy = services.filter((s) => s.health === "healthy").length;

  // Busiest four by name, everything else folded into one band, so the chart holds at any site count.
  const byTraffic = [...domains].sort((a, b) => b.stats.rps - a.stats.rps);
  const rest = byTraffic.slice(4);
  const seriesOf = (id: string, fallback: number[]) => (live ? fallback : (traffic24h[id] ?? fallback));
  const trafficSeries = [
    ...byTraffic.slice(0, 4).map((d) => ({ name: d.host, values: seriesOf(d.id, d.stats.series) })),
    ...(rest.length
      ? [{ name: `${rest.length} others`, values: seriesOf(rest[0].id, rest[0].stats.series).map((_, i) => rest.reduce((a, d) => a + (seriesOf(d.id, d.stats.series)[i] ?? 0), 0)) }]
      : []),
  ];

  const mix = live
    ? [
        { name: "Answered", value: 100 - weightedErr, color: "var(--accent)" },
        { name: "5xx server", value: weightedErr, color: "var(--err)" },
      ]
    : [
        { name: "2xx success", value: 94.2, color: "var(--accent)" },
        { name: "3xx redirect", value: 2.1, color: "#7c8aa5" },
        { name: "4xx client", value: 2.6, color: "#e2b04a" },
        { name: "5xx server", value: weightedErr, color: "var(--err)" },
      ];

  const busiest = containers
    .filter((c) => c.health !== "down")
    .map((c) => ({ name: c.name, value: Math.round(containerLoad[c.id].cpu.at(-1)!) }))
    .sort((a, b) => b.value - a.value)
    .slice(0, 5);
  const slowest = sampleServices
    .filter((s) => s.p95_ms > 0)
    .map((s) => ({ name: s.name, value: s.p95_ms }))
    .sort((a, b) => b.value - a.value)
    .slice(0, 5);
  const changes = [...raw].sort((a, b) => b.updated_at.localeCompare(a.updated_at)).slice(0, 6);

  return (
    <div className="page max-w-[1320px]">
      <header className="flex flex-wrap items-end justify-between gap-4 pb-8">
        <h1 className="text-h1">Edge overview</h1>
        <AddDomainButton />
      </header>

      <section aria-label="Edge totals" className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <StatTile label="Requests per second" value={fmtInt(Math.round(totalRps))} delta={live ? undefined : { text: "+8%", good: true }} data={edgeSeries} />
        <StatTile label="Slowest p95" value={p95} unit="ms" delta={live ? undefined : { text: "+12 ms", good: false }} data={live ? undefined : series(4, 190, 50)} color="var(--ink)" />
        <StatTile label="Server errors" value={weightedErr.toFixed(2)} unit="%" delta={live ? undefined : { text: "+0.9", good: false }} data={live ? undefined : series(21, 300, 120)} color="var(--err)" />
        {live ? (
          <StatTile label="Services healthy" value={`${healthy}/${services.length}`} />
        ) : (
          <StatTile label="Attacks blocked today" value={fmtInt(blocked)} delta={{ text: "−3%", good: true }} data={series(13, 40, 30).map((v, i) => v + (i > 20 ? 25 : 0))} color="var(--ink)" />
        )}
      </section>

      <Tile
        title="Live traffic · busiest sites"
        className="mt-4"
        action={
          <Link href="/topology" className="link mr-12 text-[13px] text-muted">
            Open Topology
          </Link>
        }
      >
        <div className="overflow-x-auto sm:overflow-visible">
          <div className="min-w-[600px] sm:min-w-0">
            <EdgeMap domains={domains} />
          </div>
        </div>
      </Tile>

      <div className="mt-4 grid gap-4 lg:grid-cols-[1.6fr_1fr]">
        <Tile title={live ? "Traffic by site · last minute" : "Traffic by site · 24 hours"}>
          {trafficSeries.length ? (
            <StackedArea series={trafficSeries} labels={live ? ["−60 s", "−45 s", "−30 s", "−15 s", "Now"] : hours} />
          ) : (
            <p className="py-10 text-center text-muted">No traffic yet.</p>
          )}
        </Tile>
        <Tile title="Responses">
          <Donut parts={mix} center={`${(100 - weightedErr).toFixed(1)}%`} sub="answered fine" />
        </Tile>
      </div>

      <div className="mt-4 grid gap-4 lg:grid-cols-[1.6fr_1fr]">
        <Tile title={live ? "Latest versions" : "Changes today"}>
          <ol className="flex flex-col">
            {live
              ? changes.map((d) => (
                  <li key={d.id} className="grid grid-cols-[56px_minmax(0,1fr)_auto] items-center gap-3 border-b border-line py-3 last:border-0">
                    <span className="figure text-[15px]">v{d.version}</span>
                    <Link href={`/sites/${d.id}/history`} className="link truncate">
                      {d.host}
                    </Link>
                    <span className="num text-[13px] text-muted">{new Date(d.updated_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span>
                  </li>
                ))
              : activity.map((a) => (
                  <li key={a.id} className="grid grid-cols-[48px_84px_minmax(0,1fr)] items-center gap-3 border-b border-line py-3 last:border-0">
                    <span className="num text-[13px] text-muted">{a.time}</span>
                    <span className="flex items-center gap-2 text-[13px] text-ink-2">
                      <span className={cn("h-3.5 w-1 rounded-full", kindTone[a.kind])} />
                      {kindWord[a.kind]}
                    </span>
                    <span className="truncate">
                      {a.text}
                      <span className="ml-2 hidden text-[13px] text-faint sm:inline">{a.host}</span>
                    </span>
                  </li>
                ))}
          </ol>
        </Tile>
        <Tile
          title={features.docker ? "Busiest containers · CPU" : live ? "Services" : "Slowest services · p95"}
          action={
            <Link href={features.docker ? "/containers" : "/services"} className="link text-[13px] text-muted">
              {features.docker ? "All containers" : "All services"}
            </Link>
          }
        >
          {features.docker ? (
            <BarList items={busiest} color="var(--accent)" format={(v) => `${v}%`} />
          ) : live ? (
            <ul className="flex flex-col">
              {services.slice(0, 8).map((s) => (
                <li key={s.id} className="flex items-center justify-between gap-3 border-b border-line py-2.5 last:border-0">
                  <span className="truncate">{s.name}</span>
                  <span className={cn("text-[13px]", s.health === "healthy" ? "text-ok" : s.health === "down" ? "text-err" : "text-warn")}>{healthWord[s.health]}</span>
                </li>
              ))}
            </ul>
          ) : (
            <BarList items={slowest} color="var(--accent)" format={(v) => `${v} ms`} />
          )}
        </Tile>
      </div>
    </div>
  );
}
