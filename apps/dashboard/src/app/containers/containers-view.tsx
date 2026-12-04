"use client";

import { useState } from "react";
import Link from "next/link";
import { Check, Plug, RotateCw } from "lucide-react";
import { containerLoad, containers, domains } from "@/lib/mock";
import { cn } from "@/lib/format";
import { Drawer } from "@/components/ui/drawer";
import { Spark, StatTile } from "@/components/charts/kit";

const word = { healthy: "Healthy", degraded: "Slow", draining: "Draining", down: "Down", unknown: "Checking" } as const;
const pill = {
  healthy: "bg-ok-soft text-ok",
  degraded: "bg-warn-soft text-warn",
  draining: "bg-warn-soft text-warn",
  down: "bg-err-soft text-err",
  unknown: "bg-surface-2 text-ink-2",
} as const;

function ConnectHost() {
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<"socket" | "tcp">("socket");
  const [done, setDone] = useState(false);
  return (
    <>
      <button type="button" className="btn btn--primary" onClick={() => setOpen(true)}>
        <Plug size={16} /> Connect Docker host
      </button>
      <Drawer
        open={open}
        onClose={() => setOpen(false)}
        title="Connect a Docker host"
        sub="Ayana watches it and lists every container it runs."
        footer={
          done ? (
            <p className="flex items-center gap-2 text-ok">
              <Check size={16} /> Connected. Containers appear within a few seconds.
            </p>
          ) : (
            <button type="submit" form="connect-host" className="btn btn--primary">
              Connect
            </button>
          )
        }
      >
        <form
          id="connect-host"
          className="flex flex-col gap-6"
          onSubmit={(e) => {
            e.preventDefault();
            setDone(true);
          }}
        >
          <div className="seg">
            <button type="button" aria-pressed={kind === "socket"} onClick={() => setKind("socket")}>
              This machine
            </button>
            <button type="button" aria-pressed={kind === "tcp"} onClick={() => setKind("tcp")}>
              Remote host
            </button>
          </div>
          <div className="field">
            <label htmlFor="docker-addr">{kind === "socket" ? "Socket" : "Address"}</label>
            <input id="docker-addr" className="input" defaultValue={kind === "socket" ? "unix:///var/run/docker.sock" : ""} key={kind} placeholder="tcp://10.0.0.5:2376" />
          </div>
          {kind === "tcp" && <p className="text-[13px] text-muted">Use TLS on remote hosts. Put the client certificate in Settings first.</p>}
        </form>
      </Drawer>
    </>
  );
}

export function ContainersView() {
  const [selected, setSelected] = useState<string | null>(null);
  const [status, setStatus] = useState<Record<string, string>>({});
  const c = containers.find((x) => x.id === selected);
  const d = domains.find((x) => x.id === c?.attached_to);
  const healthy = containers.filter((x) => x.health === "healthy").length;
  const live = containers.filter((x) => x.health !== "down");
  const avgCpu = Math.round(live.reduce((a, x) => a + containerLoad[x.id].cpu.at(-1)!, 0) / live.length);
  const mem = live.reduce((a, x) => a + containerLoad[x.id].mem, 0);
  const cpuSeries = containerLoad[containers[0].id].cpu.map((_, i) => Math.round(live.reduce((a, x) => a + containerLoad[x.id].cpu[i], 0) / live.length));

  return (
    <div className="page max-w-[1320px]">
      <header className="flex flex-wrap items-end justify-between gap-4 pb-8">
        <h1 className="text-h1">Containers</h1>
        <ConnectHost />
      </header>

      <div className="grid gap-4 sm:grid-cols-3">
        <StatTile label="Healthy" value={`${healthy}/${containers.length}`} />
        <StatTile label="Average CPU" value={avgCpu} unit="%" data={cpuSeries} />
        <StatTile label="Memory in use" value={(mem / 1024).toFixed(1)} unit="GB" />
      </div>

      <ul className="mt-4 grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {containers.map((x) => {
          const load = containerLoad[x.id];
          const routed = domains.find((y) => y.id === x.attached_to);
          return (
            <li key={x.id}>
              <button type="button" onClick={() => setSelected(x.id)} className="card-link tile flex h-full w-full flex-col overflow-hidden text-left">
                <span className="flex items-start justify-between gap-3">
                  <span className="min-w-0">
                    <span className="block truncate text-[16px] font-medium">{x.name}</span>
                    <span className="block truncate text-[12.5px] text-muted">{x.image.split("/").pop()}</span>
                  </span>
                  <span className={cn("shrink-0 rounded-full px-2.5 py-0.5 text-[12px] font-medium", pill[x.health])}>{word[x.health]}</span>
                </span>
                <span className="mt-4 text-[12px] text-muted">CPU · {Math.round(load.cpu.at(-1)!)}%</span>
                <Spark data={load.cpu.map((v) => v + 1)} color={x.health === "down" ? "var(--faint)" : x.health === "healthy" ? "var(--accent)" : "var(--warn)"} height={48} className="-mx-[22px] w-[calc(100%+44px)]" />
                <span className="mt-4 flex items-center justify-between text-[12px] text-muted">
                  <span>Memory</span>
                  <span className="num">{load.mem} MB</span>
                </span>
                <span className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-surface-2">
                  <span className="block h-full rounded-full bg-ink" style={{ width: `${(load.mem / load.memMax) * 100}%` }} />
                </span>
                <span className="mt-4 truncate text-[12.5px] text-ink-2">{routed ? routed.host : <span className="text-faint">Not routed</span>}</span>
              </button>
            </li>
          );
        })}
      </ul>

      <Drawer
        open={!!c}
        onClose={() => setSelected(null)}
        title={c?.name ?? ""}
        sub={c ? `${word[c.health]} · up ${c.uptime}` : undefined}
        footer={
          c && (
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                className="btn btn--secondary"
                disabled={status[c.id] === "Restarting…"}
                onClick={() => {
                  const id = c.id;
                  setStatus((s) => ({ ...s, [id]: "Restarting…" }));
                  setTimeout(() => setStatus((s) => ({ ...s, [id]: "Restarted just now" })), 1800);
                }}
              >
                <RotateCw size={15} /> Restart
              </button>
              {!d && (
                <Link href="/sites/new" className="btn btn--primary">
                  Route a site here
                </Link>
              )}
              {status[c.id] && <span className="text-[13px] text-muted">{status[c.id]}</span>}
            </div>
          )
        }
      >
        {c && (
          <dl className="grid grid-cols-[96px_1fr] gap-y-4 text-[14px]">
            <dt className="text-muted">Image</dt>
            <dd className="break-all">{c.image}</dd>
            <dt className="text-muted">Address</dt>
            <dd>
              {c.ip}:{c.port}
            </dd>
            <dt className="text-muted">Routed by</dt>
            <dd>
              {d ? (
                <Link href={`/sites/${d.id}`} className="link">
                  {d.host}
                </Link>
              ) : (
                "Nothing yet"
              )}
            </dd>
            {Object.keys(c.labels).length > 0 && (
              <>
                <dt className="text-muted">Labels</dt>
                <dd className="font-mono text-[12.5px]">
                  {Object.entries(c.labels).map(([k, v]) => (
                    <div key={k}>
                      {k}={v}
                    </div>
                  ))}
                </dd>
              </>
            )}
          </dl>
        )}
      </Drawer>
    </div>
  );
}
