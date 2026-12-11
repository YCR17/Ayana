"use client";

import { useMemo, useState } from "react";
import { Link } from "@/lib/nav";
import { Search } from "lucide-react";
import { traffic24h } from "@/lib/mock";
import { apiEnabled } from "@/lib/api";
import { useUiDomains } from "@/lib/edge-data";
import { useAddedDomains } from "@/lib/added-domains";
import { cn, fmtMs, fmtPct, fmtRps } from "@/lib/format";
import { Spark } from "@/components/charts/kit";
import { AddDomainButton } from "@/components/domains/add-domain";
import { firewallOf } from "@/components/edge-topology/model";
import type { Domain } from "@/lib/types";

type Sort = "busiest" | "errors" | "name";

/** The card's badge: what the site's firewall step does (the older per-site setting only when there are no routes to read). */
function firewallBadge(d: Domain): { word: string; strong: boolean } {
  const mode = d.raw ? firewallOf(d.raw) : d.pipeline.waf.enabled ? (d.pipeline.waf.mode === "prevention" ? "prevention" : "detection") : null;
  switch (mode) {
    case "prevention":
      return { word: "Blocking", strong: true };
    case "detection":
      return { word: "Watching", strong: false };
    case "off":
      return { word: "Firewall off", strong: false };
    default:
      return { word: "No firewall", strong: false };
  }
}

/** Built for hundreds of sites: search, sort, and one card per site with its own traffic. */
export function SitesView() {
  const [q, setQ] = useState("");
  const [sort, setSort] = useState<Sort>("busiest");
  const added = useAddedDomains((s) => s.items);
  const { domains } = useUiDomains();

  const list = useMemo(() => {
    const found = domains.filter((d) => d.host.toLowerCase().includes(q.trim().toLowerCase()));
    return [...found].sort((a, b) =>
      sort === "busiest" ? b.stats.rps - a.stats.rps : sort === "errors" ? b.stats.error_pct - a.stats.error_pct : a.host.localeCompare(b.host),
    );
  }, [q, sort, domains]);
  const newOnes = added.filter((d) => d.host.includes(q.trim().toLowerCase()));

  return (
    <div className="page max-w-[1320px]">
      <header className="flex flex-wrap items-end justify-between gap-4 pb-8">
        <h1 className="text-h1">
          Sites <span className="text-faint">{domains.length + added.length}</span>
        </h1>
        <AddDomainButton />
      </header>

      <div className="flex flex-wrap items-center justify-between gap-x-8 gap-y-4">
        <label className="flex h-11 min-w-0 flex-1 items-center gap-3 rounded-xl bg-surface px-4 transition-shadow focus-within:shadow-[0_0_0_2px_var(--accent)] sm:max-w-[420px]">
          <Search size={17} strokeWidth={1.6} className="text-muted" />
          <span className="sr-only">Find a site</span>
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find a site" className="h-full min-w-0 flex-1 bg-transparent outline-none placeholder:text-faint" />
        </label>
        <div className="seg">
          {(["busiest", "errors", "name"] as const).map((s) => (
            <button key={s} type="button" aria-pressed={sort === s} onClick={() => setSort(s)}>
              {s === "busiest" ? "Busiest" : s === "errors" ? "Most errors" : "A–Z"}
            </button>
          ))}
        </div>
      </div>

      <ul className="mt-6 grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
        {newOnes.map((d) => (
          <li key={d.host} className="tile flex min-h-[248px] flex-col justify-between border-2 border-dashed border-line-strong bg-bg">
            <div>
              <p className="text-[16px] font-medium">{d.host}</p>
              <p className="mt-1 text-[13px] text-muted">
                {d.target === "later" ? "No route yet" : d.target === "url" ? `→ ${d.url}` : `→ ${d.containers.map((c) => c.name).join(", ")}`}
              </p>
            </div>
            <ol className="flex flex-col gap-2 text-[13px]">
              {(d.access === "tunnel"
                ? [
                    ["Added", true],
                    ["Tunnel points here", false],
                    ["Traffic routed", d.target !== "later"],
                  ]
                : d.access === "local"
                  ? [
                      ["Added", true],
                      ["Traffic routed", d.target !== "later"],
                    ]
                  : [
                      ["Added", true],
                      ["DNS pointing here", false],
                      [d.cert === "none" ? "Certificate skipped" : "Certificate", d.cert === "none"],
                      ["Traffic routed", d.target !== "later"],
                    ]
              ).map(([label, done]) => (
                <li key={label as string} className={cn("flex items-center gap-2.5", done ? "text-ink" : "text-muted")}>
                  <span className={cn("h-1.5 w-5 rounded-full", done ? "bg-accent" : "bg-surface-2")} />
                  {label}
                </li>
              ))}
            </ol>
          </li>
        ))}

        {list.map((d) => {
          const err = d.stats.error_pct >= 2;
          // The destinations everyday traffic goes to; ones only a rule reaches come after them.
          const main = d.upstreams.filter((u) => u.weight > 0);
          const split = main.length > 1;
          const fw = firewallBadge(d);
          return (
            <li key={d.id}>
              <Link href={`/sites/${d.id}`} className="card-link tile flex min-h-[248px] flex-col overflow-hidden">
                <div className="flex items-start justify-between gap-3">
                  <span className={cn("min-w-0 truncate text-[16px] font-medium", err && "text-err")}>{d.host}</span>
                  <span className={cn("shrink-0 rounded-full px-2.5 py-0.5 text-[12px] font-medium", fw.strong ? "bg-ink text-white" : "bg-surface-2 text-ink-2")}>{fw.word}</span>
                </div>

                <Spark data={(apiEnabled ? undefined : traffic24h[d.id]) ?? d.stats.series} color={err ? "var(--err)" : "var(--accent)"} height={64} className="-mx-[22px] mt-4 w-[calc(100%+44px)]" />

                <dl className="mt-4 grid grid-cols-3 gap-2">
                  {[
                    ["req/s", fmtRps(d.stats.rps)],
                    ["p95", fmtMs(d.stats.p95_ms)],
                    ["errors", fmtPct(d.stats.error_pct)],
                  ].map(([k, v]) => (
                    <div key={k}>
                      <dd className={cn("figure text-[20px]", k === "errors" && err && "text-err")}>{v}</dd>
                      <dt className="text-[12px] text-muted">{k}</dt>
                    </div>
                  ))}
                </dl>

                <div className="mt-auto pt-4">
                  <div className="flex h-1.5 gap-[2px] overflow-hidden rounded-full">
                    {main.map((u, i) => (
                      <span key={`${u.id}-${i}`} className={cn("h-full", i % 2 ? "bg-accent" : "bg-ink")} style={{ width: `${u.weight}%` }} />
                    ))}
                  </div>
                  <p className="mt-2 truncate text-[12.5px] text-muted">
                    {split ? main.map((u) => `${u.id} ${u.weight}%`).join(" · ") : (main[0] ?? d.upstreams[0])?.id ?? "No route yet: shows the placeholder"}
                    {d.dev_overrides.length > 0 && ` · ${d.dev_overrides.length} dev`}
                  </p>
                </div>
              </Link>
            </li>
          );
        })}
      </ul>

      {list.length + newOnes.length === 0 && <p className="py-16 text-muted">No site matches “{q}”.</p>}
    </div>
  );
}
