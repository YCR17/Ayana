"use client";

import { useEffect, useMemo, useState } from "react";
import { Link } from "@/lib/nav";
import { Check, Copy, Route } from "lucide-react";
import { containers, requests as seed } from "@/lib/mock";
import type { RequestRecord } from "@/lib/types";
import { cn, fmtMs } from "@/lib/format";
import { Modal } from "@/components/ui/modal";
import { MotionToggle } from "@/components/ui/motion-toggle";
import { BarList, Donut, Tile } from "@/components/charts/kit";
import { api, apiEnabled, wsUrl, type ApiError } from "@/lib/api";
import type { ApiRecord } from "@/lib/api-types";
import { toUiRecord } from "@/lib/adapt";
import { useServices } from "@/lib/services-store";
import { features } from "@/lib/features";

type CopyAs = "curl" | "fetch" | "go";

function snippet(r: RequestRecord, kind: CopyAs): string {
  const url = `https://${r.host}${r.path}`;
  const headers = Object.entries(r.request_headers);
  if (kind === "curl") {
    return [`curl -X ${r.method} '${url}'`, ...headers.map(([k, v]) => `  -H '${k}: ${v}'`), ...(r.request_body ? [`  --data '${r.request_body}'`] : [])].join(" \\\n");
  }
  if (kind === "fetch") {
    return `await fetch("${url}", {\n  method: "${r.method}",\n  headers: {\n${headers.map(([k, v]) => `    "${k}": "${v}",`).join("\n")}\n  },${r.request_body ? `\n  body: ${JSON.stringify(r.request_body)},` : ""}\n});`;
  }
  return `req, _ := http.NewRequest("${r.method}", "${url}", ${r.request_body ? `strings.NewReader(\`${r.request_body}\`)` : "nil"})\n${headers.map(([k, v]) => `req.Header.Set("${k}", "${v}")`).join("\n")}\nres, err := http.DefaultClient.Do(req)`;
}

const paths = ["/api/products", "/api/cart", "/", "/api/session", "/assets/app.js", "/api/orders/77812"];

function synth(i: number, host: string, pool: RequestRecord[]): RequestRecord {
  const base = pool[i % pool.length];
  const now = new Date();
  const ok = Math.random() > 0.08;
  const status = ok ? 200 : Math.random() > 0.5 ? 404 : 502;
  return {
    ...base,
    host,
    ray_id: Math.random().toString(16).slice(2, 18).padEnd(16, "0"),
    time: now.toTimeString().slice(0, 8),
    method: "GET",
    path: paths[i % paths.length],
    status,
    latency_ms: Math.round(12 + Math.random() * 140),
    sanitized: status === 502,
    waf: undefined,
    request_body: undefined,
    raw_response: status === 502 ? `{"error":"connect: connection refused","upstream":"${base.upstream}"}` : base.raw_response,
    sanitized_response: status === 502 ? `{"status":502,"error_code":"UPSTREAM_UNAVAILABLE"}` : undefined,
  };
}

/** Deterministic history so the chart is never empty on first paint. */
function prefill(host: string, pool: RequestRecord[]): RequestRecord[] {
  return Array.from({ length: 54 }, (_, i) => {
    const x = Math.sin((i + host.length) * 12.9898) * 43758.5453;
    const r = x - Math.floor(x);
    const base = pool[i % pool.length];
    const status = r > 0.93 ? 502 : r > 0.86 ? 404 : 200;
    const sec = 59 - i;
    return {
      ...base,
      host,
      ray_id: `pre${i.toString(16).padStart(13, "0")}`,
      time: `14:21:${String(sec).padStart(2, "0")}`,
      method: "GET" as const,
      path: paths[i % paths.length],
      status,
      latency_ms: Math.round(14 + r * r * (status === 502 ? 2400 : 180)),
      sanitized: status === 502,
      waf: undefined,
      request_body: undefined,
      raw_response: status === 502 ? `{"error":"connect: connection refused","upstream":"${base.upstream}"}` : base.raw_response,
      sanitized_response: status === 502 ? `{"status":502,"error_code":"UPSTREAM_UNAVAILABLE"}` : undefined,
    };
  });
}

const statusColor = (s: number) => (s >= 500 ? "text-err" : s >= 400 ? "text-warn" : "text-ok");

type ReplayResult = { ok: boolean; to: string; url: string; status?: number; latency_ms: number; body?: string; error?: string };

/** Send this request again to any service or address, and see the answer beside the original. */
function ReplayPanel({ r }: { r: RequestRecord }) {
  const services = useServices((s) => s.items);
  const [to, setTo] = useState(services[0]?.id ?? "");
  const [addr, setAddr] = useState("");
  const [res, setRes] = useState<ReplayResult | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const go = async () => {
    setErr(null);
    setRes(null);
    const target = to === "__addr" ? addr.trim() : to;
    if (!target) return setErr("Pick a service or write an address");
    if (!apiEnabled) {
      const name = services.find((s) => s.id === target)?.name ?? target;
      setRes({ ok: true, to: name, url: target, status: 200, latency_ms: 38 + Math.round(Math.random() * 30), body: r.raw_response?.slice(0, 400) });
      return;
    }
    setBusy(true);
    try {
      setRes(await api.post<ReplayResult>(`/v1/requests/${r.ray_id}/replay`, { to: target }));
    } catch (e) {
      setErr((e as ApiError).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="flex flex-col gap-4">
      <div>
        <h3 className="text-h3">Send it again</h3>
        <p className="mt-1 text-[13px] text-muted">Same method, path and headers{r.method !== "GET" ? "; the body is not kept, so none is sent" : ""}.</p>
      </div>
      <div className="flex flex-wrap gap-2">
        <label htmlFor="replay-target" className="sr-only">
          Send to
        </label>
        <select id="replay-target" className="input min-w-0 flex-1" value={to} onChange={(e) => setTo(e.target.value)}>
          {services.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name} · {s.url.replace(/^https?:\/\//, "")}
            </option>
          ))}
          <option value="__addr">Another address…</option>
        </select>
        <button type="button" className="btn btn--primary" disabled={busy} aria-busy={busy} onClick={() => void go()}>
          {busy ? "Sending…" : "Replay"}
        </button>
      </div>
      {to === "__addr" && (
        <>
          <label htmlFor="replay-addr" className="sr-only">
            Address
          </label>
          <input id="replay-addr" className="input" placeholder="http://10.0.0.5:8080" value={addr} onChange={(e) => setAddr(e.target.value)} />
        </>
      )}
      {err && <p className="text-[13px] text-err">{err}</p>}
      {res && (
        <div className="grid grid-cols-2 gap-3">
          {[
            { k: "Original", status: r.status, ms: r.latency_ms, by: r.upstream },
            { k: "Replay", status: res.status ?? 0, ms: res.latency_ms, by: res.to },
          ].map((c) => (
            <div key={c.k} className="rounded-xl bg-surface p-3">
              <p className="label">{c.k}</p>
              <p className={cn("figure mt-1 text-[22px]", c.status ? statusColor(c.status) : "text-err")}>{c.status || "—"}</p>
              <p className="text-[12.5px] text-muted">
                {fmtMs(Math.round(c.ms))} · {c.by}
              </p>
            </div>
          ))}
          {res.error && <p className="col-span-2 text-[13px] text-err">{res.error}</p>}
          {res.body && <pre className="code col-span-2 max-h-48 overflow-auto text-[12px]">{res.body}</pre>}
        </div>
      )}
    </section>
  );
}

function Detail({ r }: { r: RequestRecord }) {
  const [copyAs, setCopyAs] = useState<CopyAs>("curl");
  const [copied, setCopied] = useState(false);
  const [replayTo, setReplayTo] = useState("abc-1");
  const [replay, setReplay] = useState<string | null>(null);

  return (
    <div className="flex flex-col gap-10">
      <dl className="grid grid-cols-3 gap-4">
        {[
          ["Status", <span key="s" className={statusColor(r.status)}>{r.status}</span>],
          ["Time", fmtMs(r.latency_ms)],
          ["Served by", r.upstream],
        ].map(([k, v]) => (
          <div key={k as string} className="min-w-0">
            <dd className="figure truncate text-[24px]">{v}</dd>
            <dt className="mt-1 text-[13px] text-muted">{k}</dt>
          </div>
        ))}
      </dl>

      {/* How the visit arrived: the real visitor, the tunnel it came through, and what Ayana saw. */}
      <div>
        <p className="label mb-3">How it arrived</p>
        <ol className="flex items-start">
          {[
            { word: r.client_ip || "Visitor", sub: r.country ? `Visitor · ${r.country}` : "Visitor" },
            ...(r.via_proxy ? [{ word: r.cf_ray ? "Cloudflare" : "Proxy", sub: r.cf_ray ? `Ray ${r.cf_ray}` : "Trusted hop" }] : []),
            { word: "Ayana", sub: (r.scheme ?? "http").toUpperCase(), on: true },
          ].map((h, i, all) => (
            <li key={i} className="flex min-w-0 flex-1 items-start">
              <span className="min-w-0">
                <span className={cn("block truncate rounded-lg px-2.5 py-1.5 text-[13px] font-medium", h.on ? "bg-accent text-white" : "bg-surface")}>{h.word}</span>
                <span className="mt-1 block truncate px-0.5 text-[12px] text-muted">{h.sub}</span>
              </span>
              {i < all.length - 1 && <span aria-hidden className="mx-2 mt-[15px] h-px min-w-4 flex-1 border-t border-dashed border-line-strong" />}
            </li>
          ))}
        </ol>
        {apiEnabled && (
          <Link href={`/topology?ray=${encodeURIComponent(r.ray_id)}`} className="link mt-4 inline-flex items-center gap-1.5 text-[13.5px]">
            <Route size={14} /> Show its path on the map
          </Link>
        )}
      </div>

      {r.waf && (
        <p className="text-ink-2">
          Firewall rule {r.waf.rule_id} {r.waf.action === "blocked" ? "blocked this request." : "flagged this request but let it through."}
        </p>
      )}

      {r.raw_response && (
        <section className="flex flex-col gap-5">
          <h3 className="text-h3">Response</h3>
          {r.sanitized ? (
            <>
              <div>
                <p className="label mb-2">What the backend sent</p>
                <pre className="code code--err">{r.raw_response}</pre>
              </div>
              <div>
                <p className="label mb-2">What the visitor saw</p>
                <pre className="code code--ok">{r.sanitized_response}</pre>
              </div>
            </>
          ) : (
            <pre className="code">{r.raw_response}</pre>
          )}
        </section>
      )}

      <section className="flex flex-col gap-4">
        <div className="flex items-center justify-between">
          <h3 className="text-h3">Copy as</h3>
          <div className="seg">
            {(["curl", "fetch", "go"] as const).map((k) => (
              <button key={k} type="button" aria-pressed={copyAs === k} onClick={() => setCopyAs(k)}>
                {k === "curl" ? "cURL" : k === "fetch" ? "Fetch" : "Go"}
              </button>
            ))}
          </div>
        </div>
        <pre className="code">{snippet(r, copyAs)}</pre>
        <button
          type="button"
          className="btn btn--secondary self-start"
          onClick={() => {
            navigator.clipboard?.writeText(snippet(r, copyAs));
            setCopied(true);
            setTimeout(() => setCopied(false), 1600);
          }}
        >
          {copied ? <Check size={15} className="text-ok" /> : <Copy size={15} />}
          {copied ? "Copied" : "Copy"}
        </button>
      </section>

      <ReplayPanel r={r} />
      {/* Sample mode: the old container replay, kept with Docker discovery (lib/features.ts). */}
      {!apiEnabled && features.docker && (
        <section className="flex flex-col gap-4">
          <h3 className="text-h3">Send it to a container</h3>
          <div className="flex flex-wrap gap-2">
            <label htmlFor="replay-to" className="sr-only">
              Container to send to
            </label>
            <select id="replay-to" className="input min-w-0 flex-1" value={replayTo} onChange={(e) => setReplayTo(e.target.value)}>
              {containers
                .filter((c) => c.health !== "down")
                .map((c) => (
                  <option key={c.id} value={c.name}>
                    {c.name}
                  </option>
                ))}
            </select>
            <button type="button" className="btn btn--primary" onClick={() => setReplay(`${replayTo} answered 200 in 41 ms`)}>
              Replay
            </button>
          </div>
          {replay && <p className="text-[13px] text-ok">{replay}</p>}
        </section>
      )}
    </div>
  );
}

/** Status mix, latency percentiles and busiest paths of the requests on screen. */
function summarize(rows: RequestRecord[]) {
  const n = rows.length || 1;
  const count = (f: (r: RequestRecord) => boolean) => rows.filter(f).length;
  const mix = [
    { name: "2xx success", value: (100 * count((r) => r.status < 300)) / n, color: "var(--accent)" },
    { name: "3xx redirect", value: (100 * count((r) => r.status >= 300 && r.status < 400)) / n, color: "#7c8aa5" },
    { name: "4xx client", value: (100 * count((r) => r.status >= 400 && r.status < 500)) / n, color: "#e2b04a" },
    { name: "5xx server", value: (100 * count((r) => r.status >= 500)) / n, color: "var(--err)" },
  ];
  const lat = rows.map((r) => r.latency_ms).sort((a, b) => a - b);
  const pct = (p: number) => (lat.length ? Math.round(lat[Math.min(lat.length - 1, Math.floor((lat.length - 1) * p))]) : 0);
  const latency = [
    { name: "p50", value: pct(0.5) },
    { name: "p90", value: pct(0.9) },
    { name: "p95", value: pct(0.95) },
    { name: "p99", value: pct(0.99) },
  ];
  const byPath = new Map<string, number>();
  rows.forEach((r) => {
    const p = r.path.split("?")[0];
    byPath.set(p, (byPath.get(p) ?? 0) + 1);
  });
  const paths = [...byPath.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([name, value]) => ({ name, value }));
  return { mix, latency, paths };
}

const barTone = (x: RequestRecord) =>
  x.waf?.action === "blocked" ? "bg-accent" : x.status >= 500 ? "bg-err" : x.status >= 400 ? "bg-warn" : "bg-ink";

// Bar height reads latency on a log scale: 2 ms is a stub, 30 s fills the chart.
const barHeight = (ms: number) => Math.max(4, Math.min(100, (Math.log10(Math.max(ms, 2)) / Math.log10(30000)) * 100));

export function LiveInspector({ host, domainId }: { host: string; domainId: string }) {
  const [pool] = useState(() => {
    const own = seed.filter((x) => x.host === host);
    return own.length ? own : seed.map((x) => ({ ...x, host }));
  });
  // Samples start full (same on server and client); the live edge fills in after mount.
  const [rows, setRows] = useState<RequestRecord[]>(() => (apiEnabled ? [] : [...pool, ...prefill(host, pool)].slice(0, 60)));
  const [selected, setSelected] = useState<string | null>(null);
  const [live, setLive] = useState(true);
  const [filter, setFilter] = useState<"all" | "errors" | "waf">("all");
  const [streamErr, setStreamErr] = useState<string | null>(null);

  const [hovering, setHovering] = useState(false);

  // New rows never push the list while the pointer is on it or a request is open.
  useEffect(() => {
    if (!live || selected || hovering) return;
    if (!apiEnabled) {
      let i = 0;
      const t = setInterval(() => setRows((r) => [synth(i++, host, pool), ...r].slice(0, 60)), 1600);
      return () => clearInterval(t);
    }
    // Live: catch up from the ring buffer, then follow the stream.
    let closed = false;
    api
      .get<ApiRecord[]>(`/v1/domains/${domainId}/requests?limit=60`)
      .then((list) => !closed && setRows(list.map(toUiRecord)))
      .catch((e: Error) => !closed && setStreamErr(e.message));
    const ws = new WebSocket(wsUrl(`/v1/ws?domain=${encodeURIComponent(domainId)}`));
    ws.onmessage = (m) => {
      const ev = JSON.parse(m.data) as { type: string; request?: ApiRecord };
      if (ev.type === "request" && ev.request) {
        const rec = toUiRecord(ev.request);
        setRows((r) => [rec, ...r].slice(0, 60));
      }
    };
    ws.onerror = () => !closed && setStreamErr("The live stream dropped; pause and resume to reconnect.");
    return () => {
      closed = true;
      ws.close();
    };
  }, [live, selected, hovering, host, pool, domainId]);

  const visible = useMemo(
    () => rows.filter((r) => (filter === "errors" ? r.status >= 400 && !r.waf : filter === "waf" ? r.waf?.action === "blocked" : true)).slice().reverse(),
    [rows, filter],
  );
  const r = rows.find((x) => x.ray_id === selected);
  const summary = useMemo(() => summarize(rows), [rows]);

  const legend = [
    { id: "all" as const, tone: "bg-ink", word: "All" },
    { id: "errors" as const, tone: "bg-err", word: "Errors" },
    { id: "waf" as const, tone: "bg-accent", word: "Blocked" },
  ];

  return (
    <div className="page max-w-[1320px]">
      <h2 className="sr-only">Requests</h2>

      <Tile title="Every request, live" action={<MotionToggle running={live} onToggle={() => setLive((l) => !l)} />}>
      {streamErr && <p className="mb-2 text-[13px] text-err">{streamErr}</p>}
      {apiEnabled && rows.length === 0 && !streamErr && <p className="mb-2 text-[13px] text-muted">No requests yet. Send some to {host} through the edge.</p>}
      {/* one bar per request: height = time taken, colour = outcome; newest on the right */}
      <div
        className="relative mt-4 h-[clamp(200px,32vh,300px)] border-b border-line-strong"
        onMouseEnter={() => setHovering(true)}
        onMouseLeave={() => setHovering(false)}
      >
        {[100, 66, 33].map((p) => (
          <span key={p} aria-hidden className="absolute inset-x-0 h-px bg-line" style={{ bottom: `${p}%` }} />
        ))}
        <span className="num absolute top-0 left-0 -translate-y-full pb-1 text-[12px] text-faint">30 s</span>
        <span className="num absolute left-0 -translate-y-full pb-1 text-[12px] text-faint" style={{ bottom: "33%" }}>
          30 ms
        </span>
        {/* Clipped across: on a narrow screen the oldest bars drop off the left instead of
            spilling out of the card. Tips rise above, so only the sides are clipped. */}
        <div className="absolute inset-y-0 right-0 left-12 flex items-end justify-end gap-[3px] overflow-x-clip">
          {visible.map((x, i) => (
            <button
              key={x.ray_id}
              type="button"
              onClick={() => setSelected(x.ray_id)}
              aria-label={`${x.status} ${x.method} ${x.path}, ${fmtMs(x.latency_ms)}`}
              className={cn(
                "tip group flex h-full max-w-[12px] min-w-[3px] flex-1 shrink-0 items-end",
                i >= visible.length - 12 ? "tip--end" : i < 6 ? "tip--start" : "",
              )}
            >
              <span
                className={cn("block w-full rounded-t-[2px] transition-[opacity,transform] duration-150 group-hover:opacity-70", barTone(x), selected === x.ray_id && "ring-2 ring-accent ring-offset-2")}
                style={{ height: `${barHeight(x.latency_ms).toFixed(2)}%`, opacity: x.status < 400 && !x.waf ? "0.28" : "1" }}
              />
              <span className="tip__body">
                <span className={statusColor(x.status)}>{x.status}</span> {x.method} {x.path} · {fmtMs(x.latency_ms)}
              </span>
            </button>
          ))}
        </div>
      </div>

      <div className="mt-4 flex gap-5">
        {legend.map((l) => (
          <button
            key={l.id}
            type="button"
            aria-pressed={filter === l.id}
            onClick={() => setFilter(l.id)}
            className={cn("flex h-8 items-center gap-2 text-[13px] transition-colors", filter === l.id ? "text-ink" : "text-faint hover:text-muted")}
          >
            <span className={cn("size-2.5 rounded-[2px]", l.tone, l.id === "all" && "opacity-30")} />
            {l.word}
          </button>
        ))}
      </div>
      </Tile>

      <div className="mt-4 grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        <Tile title="Responses">
          <Donut parts={summary.mix} center={rows.length} sub="last requests" size={140} />
        </Tile>
        <Tile title="Response time">
          <BarList items={summary.latency} color="var(--ink)" format={(v) => fmtMs(v)} />
        </Tile>
        <Tile title="Busiest paths · req/s" className="md:col-span-2 xl:col-span-1">
          <BarList items={summary.paths} color="var(--accent)" />
        </Tile>
      </div>

      <Tile title="Latest" className="mt-4">
        {/* Every column stays on a narrow screen: the table scrolls inside its card. */}
        <div className="overflow-x-auto">
          <table className="w-full min-w-[900px] table-fixed text-left">
            <thead>
              <tr className="text-[12px] text-muted">
                <th className="w-[92px] px-2 pb-2 font-normal">Time</th>
                <th className="w-[62px] px-2 pb-2 font-normal">Status</th>
                <th className="w-[21%] px-2 pb-2 font-normal">Domain</th>
                <th className="px-2 pb-2 font-normal">Request</th>
                <th className="w-[190px] px-2 pb-2 font-normal">Visitor</th>
                <th className="w-[140px] px-2 pb-2 font-normal">Served by</th>
                <th className="w-[80px] px-2 pb-2 text-right font-normal">Took</th>
              </tr>
            </thead>
            <tbody>
              {rows.slice(0, 20).map((x) => (
                <tr key={x.ray_id} onClick={() => setSelected(x.ray_id)} className="cursor-pointer border-t border-line align-top transition-colors duration-150 hover:bg-bg">
                  <td className="num px-2 py-2.5 text-[13px] text-muted">{x.time.slice(0, 8)}</td>
                  <td className={cn("num px-2 py-2.5 font-medium", statusColor(x.status))}>{x.status}</td>
                  <td className="truncate px-2 py-2.5" title={x.host}>
                    {x.host}
                  </td>
                  <td className="px-2 py-2.5">
                    {/* the row's click, reachable by keyboard */}
                    <button type="button" className="block w-full truncate text-left" title={x.path}>
                      <span className="mr-2 text-[12px] font-medium text-muted">{x.method}</span>
                      {x.path}
                    </button>
                  </td>
                  <td className="px-2 py-2.5">
                    <span className="num block truncate text-[13px]">{x.client_ip || "—"}</span>
                    <span className="block truncate text-[12px] text-muted">
                      {[x.country, (x.scheme ?? "http").toUpperCase(), x.via_proxy ? (x.cf_ray ? "Cloudflare" : "Proxy") : ""].filter(Boolean).join(" · ")}
                    </span>
                  </td>
                  <td className="truncate px-2 py-2.5 text-[13px] text-muted" title={x.waf ? "Firewall" : x.upstream}>
                    {x.waf ? "Firewall" : x.upstream}
                  </td>
                  <td className="num px-2 py-2.5 text-right text-[13px] text-ink-2">{fmtMs(x.latency_ms)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Tile>

      <Modal
        size="lg"
        open={!!r}
        onClose={() => setSelected(null)}
        title={r ? `${r.method} ${r.path}` : ""}
        sub={r ? `${r.host} · ${r.client_ip} (${r.country}) · ray ${r.ray_id}` : undefined}
      >
        {r && <Detail key={r.ray_id} r={r} />}
      </Modal>
    </div>
  );
}
