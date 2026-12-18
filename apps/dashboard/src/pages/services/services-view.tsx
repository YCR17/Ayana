"use client";

import { useMemo, useState } from "react";
import { Link, useRouter, useSearchParams } from "@/lib/nav";
import { Check, Plus, Search, Server, Trash2 } from "lucide-react";
import type { Service } from "@/lib/types";
import type { ApiError } from "@/lib/api";
import { cn, fmtMs, fmtRps } from "@/lib/format";
import { normalizeUrl, usedBy, useServices } from "@/lib/services-store";
import { Modal } from "@/components/ui/modal";
import { Spark, StatTile } from "@/components/charts/kit";
import { ServiceFields, validateService, type ServiceDraft } from "@/components/services/service-fields";

const word = { healthy: "Healthy", degraded: "Slow", draining: "Draining", down: "Down", unknown: "Checking" } as const;
const pill = {
  healthy: "bg-ok-soft text-ok",
  degraded: "bg-warn-soft text-warn",
  draining: "bg-warn-soft text-warn",
  down: "bg-err-soft text-err",
  unknown: "bg-surface-2 text-ink-2",
} as const;

function toDraft(s: Service): ServiceDraft {
  return { name: s.name, url: s.url, health_path: s.health_path, health_tcp: s.health_tcp ?? false, interval_s: s.interval_s, timeout_s: s.timeout_s, skip_tls_verify: s.skip_tls_verify, host_header: s.host_header ?? "", tags: s.tags, notes: s.notes ?? "" };
}

function Editor({ s, onClose }: { s: Service; onClose: () => void }) {
  const items = useServices((x) => x.items);
  const update = useServices((x) => x.update);
  const remove = useServices((x) => x.remove);
  const [d, setD] = useState<ServiceDraft>(() => toDraft(s));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [saved, setSaved] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [apiErr, setApiErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<"save" | "remove" | null>(null);
  const users = usedBy(s);
  const run = async (what: "save" | "remove", f: () => Promise<void>) => {
    setApiErr(null);
    setBusy(what);
    try {
      await f();
    } catch (e) {
      const err = e as ApiError;
      setApiErr(err.problems?.length ? err.problems.map((p) => `${p.path}: ${p.message}`).join(" · ") : err.message);
      throw e;
    } finally {
      setBusy(null);
    }
  };

  return (
    <Modal
      open
      onClose={onClose}
      title={s.name}
      sub={`${word[s.health]} · ${s.url}`}
      footer={
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            className="btn btn--primary"
            disabled={busy !== null}
            aria-busy={busy === "save"}
            onClick={() => {
              const errs = validateService(d, items.filter((x) => x.id !== s.id).map((x) => x.name));
              setErrors(errs);
              if (Object.keys(errs).length) return;
              run("save", () => update(s.id, { ...d, url: normalizeUrl(d.url), host_header: d.host_header || undefined }))
                .then(() => setSaved(true))
                .catch(() => {});
            }}
          >
            {saved ? <Check size={15} /> : null} {saved ? "Saved" : "Save"}
          </button>
          {users.length === 0 &&
            (confirm ? (
              <>
                <button
                  type="button"
                  className="btn btn--danger"
                  disabled={busy !== null}
                  aria-busy={busy === "remove"}
                  onClick={() => {
                    run("remove", () => remove(s.id))
                      .then(onClose)
                      .catch(() => {});
                  }}
                >
                  Yes, remove
                </button>
                <button type="button" className="btn btn--quiet" onClick={() => setConfirm(false)}>
                  Keep
                </button>
              </>
            ) : (
              <button type="button" className="btn btn--quiet ml-auto text-err" onClick={() => setConfirm(true)}>
                <Trash2 size={15} /> Remove
              </button>
            ))}
          {apiErr && <p className="w-full text-[13px] text-err">{apiErr}</p>}
        </div>
      }
    >
      <div className="flex flex-col gap-8">
        <div className="grid grid-cols-3 gap-3">
          {[
            ["req/s", fmtRps(s.rps)],
            ["p95", s.p95_ms ? fmtMs(s.p95_ms) : "—"],
            ["health", word[s.health]],
          ].map(([k, v]) => (
            <div key={k} className="tile !p-3.5">
              <p className={cn("figure text-[20px]", k === "health" && s.health !== "healthy" && (s.health === "down" ? "text-err" : "text-warn"))}>{v}</p>
              <p className="text-[12px] text-muted">{k}</p>
            </div>
          ))}
        </div>

        <div>
          <p className="mb-2 text-[15px] font-medium">Used by</p>
          {users.length ? (
            <ul className="flex flex-wrap gap-2">
              {users.map((u) => (
                <li key={u.id}>
                  <Link href={`/sites/${u.id}`} className="inline-flex h-8 items-center rounded-lg bg-surface px-3 text-[13.5px] transition-colors hover:bg-surface-2">
                    {u.host}
                  </Link>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-[13.5px] text-muted">No site sends traffic here yet. Connect it to a site in Topology.</p>
          )}
          {users.length > 0 && <p className="mt-2 text-[12.5px] text-muted">Remove it from these routes before deleting the service.</p>}
        </div>

        <ServiceFields
          d={d}
          errors={errors}
          set={(p) => {
            setD((x) => ({ ...x, ...p }));
            setSaved(false);
          }}
        />
      </div>
    </Modal>
  );
}

export function ServicesView() {
  const items = useServices((s) => s.items);
  const params = useSearchParams();
  const router = useRouter();
  const [q, setQ] = useState("");
  const [tag, setTag] = useState<string | null>(null);
  const open = items.find((s) => s.id === params.get("open"));

  const tags = useMemo(() => [...new Set(items.flatMap((s) => s.tags))].sort(), [items]);
  const list = items.filter((s) => (s.name + s.url).toLowerCase().includes(q.trim().toLowerCase()) && (!tag || s.tags.includes(tag)));
  const healthy = items.filter((s) => s.health === "healthy").length;
  const busy = items.filter((s) => s.rps > 0);
  const slowest = [...items].sort((a, b) => b.p95_ms - a.p95_ms)[0];

  return (
    <div className="page max-w-[1320px]">
      <header className="flex flex-wrap items-end justify-between gap-4 pb-8">
        <h1 className="text-h1">
          Services <span className="text-faint">{items.length}</span>
        </h1>
        <Link href="/services/new" className="btn btn--primary">
          <Plus size={16} /> Add service
        </Link>
      </header>

      <div className="grid gap-4 sm:grid-cols-3">
        <StatTile label="Healthy" value={`${healthy}/${items.length}`} />
        <StatTile label="Getting traffic" value={busy.length} unit={`of ${items.length}`} />
        <StatTile label="Slowest p95" value={slowest?.p95_ms ?? 0} unit={`ms · ${slowest?.name ?? ""}`} />
      </div>

      <div className="mt-6 flex flex-wrap items-center gap-x-6 gap-y-3">
        <label className="flex h-11 min-w-[260px] flex-1 items-center gap-3 rounded-xl bg-surface px-4 transition-shadow focus-within:shadow-[0_0_0_2px_var(--accent)] sm:max-w-[360px]">
          <Search size={17} strokeWidth={1.6} className="text-muted" />
          <span className="sr-only">Find a service</span>
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find by name or address" className="h-full min-w-0 flex-1 bg-transparent outline-none placeholder:text-faint" />
        </label>
        <div className="flex flex-wrap gap-1.5">
          {[null, ...tags].map((t) => (
            <button
              key={t ?? "all"}
              type="button"
              aria-pressed={tag === t}
              onClick={() => setTag(t)}
              className={cn("h-8 rounded-full px-3 text-[13px] transition-colors", tag === t ? "bg-ink text-white" : "bg-surface text-ink-2 hover:bg-surface-2")}
            >
              {t ?? "All"}
            </button>
          ))}
        </div>
      </div>

      <ul className="mt-6 grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
        {list.map((s) => {
          const users = usedBy(s);
          return (
            <li key={s.id}>
              <button type="button" onClick={() => router.replace(`/services?open=${s.id}`, { scroll: false })} className="card-link tile flex h-full w-full flex-col overflow-hidden text-left">
                <span className="flex items-start justify-between gap-3">
                  <span className="flex min-w-0 items-center gap-3">
                    <span className="grid size-9 shrink-0 place-items-center rounded-xl bg-ink text-white">
                      <Server size={16} strokeWidth={1.6} />
                    </span>
                    <span className="min-w-0">
                      <span className="block truncate text-[16px] font-medium">{s.name}</span>
                      <span className="block truncate text-[12.5px] text-muted">{s.url.replace(/^https?:\/\//, "")}</span>
                    </span>
                  </span>
                  <span className={cn("shrink-0 rounded-full px-2.5 py-0.5 text-[12px] font-medium", pill[s.health])}>{word[s.health]}</span>
                </span>

                <span className="mt-4 flex items-baseline justify-between text-[12px] text-muted">
                  <span>Response time</span>
                  <span className="num text-ink-2">{s.p95_ms ? `p95 ${fmtMs(s.p95_ms)}` : "No data yet"}</span>
                </span>
                <Spark
                  data={s.series.map((v) => v + 1)}
                  height={48}
                  color={s.health === "down" ? "var(--faint)" : s.health === "healthy" ? "var(--accent)" : "var(--warn)"}
                  className="-mx-[22px] w-[calc(100%+44px)]"
                />

                <span className="mt-4 flex flex-wrap items-center gap-1.5">
                  {users.length ? (
                    users.map((u) => (
                      <span key={u.id} className="rounded-md bg-bg px-2 py-0.5 text-[12.5px] text-ink-2">
                        {u.host}
                      </span>
                    ))
                  ) : (
                    <span className="text-[12.5px] text-faint">Not used by any site</span>
                  )}
                </span>
                <span className="mt-auto flex items-center justify-between pt-4 text-[12.5px] text-muted">
                  <span>{s.tags.map((t) => `#${t}`).join(" ")}</span>
                  <span className="num">{fmtRps(s.rps)} req/s</span>
                </span>
              </button>
            </li>
          );
        })}
      </ul>

      {list.length === 0 && <p className="py-16 text-muted">No service matches.</p>}

      {open && <Editor key={open.id} s={open} onClose={() => router.replace("/services", { scroll: false })} />}
    </div>
  );
}
