"use client";

import { useEffect, useState } from "react";
import { snapshots } from "@/lib/mock";
import { cn } from "@/lib/format";
import type { Domain, Snapshot } from "@/lib/types";
import type { ApiSnapshot } from "@/lib/api-types";
import { api, apiEnabled, type ApiError } from "@/lib/api";
import { useEdgeData } from "@/lib/edge-data";
import { Modal } from "@/components/ui/modal";
import { StatTile, Tile } from "@/components/charts/kit";

/** Line diff of two config documents (live stats and version stamps left out). */
function diff(prev: ApiSnapshot["config"] | undefined, next: ApiSnapshot["config"]): Snapshot["diff"] {
  const lines = (c?: ApiSnapshot["config"]) => {
    if (!c) return [];
    const { version, updated_at, stats, ...rest } = c;
    void version;
    void updated_at;
    void stats;
    return JSON.stringify(rest, null, 2).split("\n");
  };
  const a = lines(prev);
  const b = lines(next);
  // Ordered line diff (longest common subsequence), indentation kept, so changes read in place.
  const n = a.length;
  const m = b.length;
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  const all: Snapshot["diff"] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) {
      all.push({ kind: "context", line: a[i] });
      i++;
      j++;
    } else if (j < m && (i === n || lcs[i][j + 1] >= lcs[i + 1][j])) all.push({ kind: "add", line: b[j++] });
    else all.push({ kind: "remove", line: a[i++] });
  }
  if (!all.some((l) => l.kind !== "context")) return [{ kind: "context", line: "No config change" }];
  // Three unchanged lines around each change; longer unchanged stretches fold into one line.
  const near = all.map((_, k) => all.slice(Math.max(0, k - 3), k + 4).some((l) => l.kind !== "context"));
  const out: Snapshot["diff"] = [];
  for (let k = 0; k < all.length; k++) {
    if (near[k]) {
      out.push(all[k]);
      continue;
    }
    let run = 0;
    while (k + run < all.length && !near[k + run]) run++;
    out.push({ kind: "context", line: `⋯ ${run} unchanged ${run === 1 ? "line" : "lines"}` });
    k += run - 1;
  }
  return out;
}

function fromApi(list: ApiSnapshot[], live: number): Snapshot[] {
  const asc = [...list].sort((x, y) => x.version - y.version);
  return asc
    .map((s, i) => {
      const d = diff(asc[i - 1]?.config, s.config);
      return {
        id: String(s.version),
        version: s.version,
        time: new Date(s.created_at).toLocaleString([], { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }),
        author: s.author,
        host: s.config.host,
        summary: s.summary,
        current: s.version === live,
        // with the live engine the bar shows how much each version changed
        error_pct_after: d.filter((l) => l.kind !== "context").length,
        diff: d,
      };
    })
    .reverse();
}

export function SnapshotsView({ domain }: { domain: Domain }) {
  const live = apiEnabled && !!domain.raw;
  const [own, setOwn] = useState<Snapshot[]>(() => (live ? [] : snapshots.filter((x) => x.host === domain.host)));
  const [current, setCurrent] = useState<string | undefined>(() => (live ? String(domain.version) : own.find((s) => s.current)?.id));
  const [selected, setSelected] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const s = own.find((x) => x.id === selected);
  const ordered = [...own].reverse();
  const maxErr = Math.max(1, ...own.map((x) => x.error_pct_after ?? 0));

  useEffect(() => {
    if (!live) return;
    let stop = false;
    api
      .get<ApiSnapshot[]>(`/v1/domains/${domain.id}/snapshots?limit=30`)
      .then((list) => !stop && setOwn(fromApi(list, domain.version ?? 0)))
      .catch((e: ApiError) => !stop && setErr(e.message));
    return () => {
      stop = true;
    };
  }, [live, domain.id, domain.version]);

  const rollback = async (version: number) => {
    setErr(null);
    if (!live) {
      setCurrent(String(version));
      return;
    }
    try {
      await api.post(`/v1/domains/${domain.id}/snapshots/${version}/rollback`);
      await useEdgeData.getState().refresh();
      setSelected(null);
    } catch (e) {
      setErr((e as ApiError).message);
    }
  };

  if (own.length === 0) {
    return (
      <div className="page">
        <h2 className="sr-only">History</h2>
        <div className="flex h-[clamp(220px,40vh,340px)] items-end gap-[clamp(12px,3vw,40px)] border-b border-line-strong">
          <span className="block h-[3%] max-w-[96px] flex-1 rounded-t-[3px] bg-ink" />
        </div>
        <p className="figure mt-3 text-[18px]">v1</p>
      </div>
    );
  }

  return (
    <div className="page max-w-[1320px]">
      <h2 className="sr-only">History</h2>

      <div className="grid gap-4 sm:grid-cols-3">
        <StatTile label="Versions" value={own.length} />
        <StatTile label="Rollbacks" value={live ? own.filter((x) => x.summary.startsWith("Rolled back")).length : 1} />
        <StatTile label="Live version" value={`v${own.find((x) => x.id === current)?.version ?? "—"}`} />
      </div>

      <div className="mt-4 grid gap-4 lg:grid-cols-[1.3fr_1fr]">
      {/* each version is a column: the error rate that followed it, or (live engine) how much it changed */}
      <Tile title={live ? "Lines changed per version" : "Errors after each change"}>
        {err && <p className="mb-2 text-[13px] text-err">{err}</p>}
        <div className="relative mt-2 flex h-[clamp(200px,34vh,300px)] items-end gap-[clamp(10px,2.5vw,32px)] border-b border-line-strong">
          {ordered.slice(-12).map((x) => {
            const err = live ? 0 : (x.error_pct_after ?? 0);
            const amount = x.error_pct_after ?? 0;
            const isLive = x.id === current;
            return (
              <button
                key={x.id}
                type="button"
                onClick={() => {
                  setSelected(x.id);
                  setConfirming(false);
                }}
                aria-label={live ? `v${x.version}: ${x.summary}, ${amount} lines changed` : `v${x.version}: ${x.summary}, ${err}% errors after`}
                className="tip group flex h-full max-w-[96px] flex-1 flex-col items-stretch justify-end"
              >
                <span
                  className={cn(
                    "block rounded-t-[3px] transition-[height,opacity] duration-300 group-hover:opacity-80",
                    err >= 5 ? "bg-err" : isLive ? "bg-accent" : "bg-ink/20",
                  )}
                  style={{ height: `${Math.max(3, (amount / maxErr) * 100)}%` }}
                />
                <span className="tip__body">
                  {x.summary} · {live ? `${amount} lines` : `${err}%`}
                </span>
              </button>
            );
          })}
        </div>
        <div className="mt-3 flex gap-[clamp(10px,2.5vw,32px)]">
          {ordered.slice(-12).map((x) => (
            <span key={x.id} className={cn("figure max-w-[96px] flex-1 text-[18px]", x.id === current ? "text-ink" : "text-faint")}>
              v{x.version}
            </span>
          ))}
        </div>
      </Tile>

      <Tile title="Versions">
        <ul className="flex flex-col gap-1">
          {own.map((x) => {
            const added = x.diff.filter((l) => l.kind === "add").length;
            const removed = x.diff.filter((l) => l.kind === "remove").length;
            return (
              <li key={x.id}>
                <button
                  type="button"
                  onClick={() => {
                    setSelected(x.id);
                    setConfirming(false);
                  }}
                  className="grid w-full grid-cols-[32px_minmax(0,1fr)_auto] items-center gap-3 rounded-xl px-2 py-2.5 text-left transition-colors duration-150 hover:bg-bg"
                >
                  <span className="grid size-8 place-items-center rounded-full bg-ink text-[12px] font-medium text-white uppercase">{x.author[0]}</span>
                  <span className="min-w-0">
                    <span className="block truncate font-medium">{x.summary}</span>
                    <span className="block text-[12.5px] text-muted">
                      v{x.version} · {x.time}
                      {x.id === current && <span className="ml-2 font-medium text-accent">Live</span>}
                    </span>
                  </span>
                  <span className="num text-[12.5px]">
                    <span className="text-ok">+{added}</span> <span className="text-err">−{removed}</span>
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      </Tile>
      </div>

      <Modal
        size="lg"
        open={!!s}
        onClose={() => setSelected(null)}
        title={s ? s.summary : ""}
        sub={s ? `v${s.version} · ${s.time} · ${s.author}` : undefined}
        footer={
          s &&
          (s.id === current ? (
            <p className="text-ok">Running now</p>
          ) : confirming ? (
            <div className="flex flex-wrap items-center gap-3">
              <button
                type="button"
                className="btn btn--accent"
                onClick={() => {
                  setConfirming(false);
                  void rollback(s.version).then(() => !live && setCurrent(s.id));
                }}
              >
                Yes, roll back
              </button>
              <button type="button" className="btn btn--quiet" onClick={() => setConfirming(false)}>
                Cancel
              </button>
            </div>
          ) : (
            <button type="button" className="btn btn--primary" onClick={() => setConfirming(true)}>
              Roll back to v{s.version}
            </button>
          ))
        }
      >
        {s && (
          <div className="overflow-x-auto font-mono text-[12.5px] leading-[1.85]" style={{ fontStretch: "75%" }}>
            {s.diff.map((l, i) => (
              <div
                key={i}
                className={cn(
                  "w-max min-w-full border-l-2 pl-3 whitespace-pre",
                  l.kind === "add" && "border-ok text-ok",
                  l.kind === "remove" && "border-err text-err line-through decoration-err/40",
                  l.kind === "context" && "border-transparent text-faint",
                )}
              >
                {l.line}
              </div>
            ))}
          </div>
        )}
      </Modal>
    </div>
  );
}
