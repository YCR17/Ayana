"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Boxes, CornerDownLeft, Globe, Laptop, LayoutGrid, Plus, Search, Server, Settings, UserRound, Users, Waypoints } from "lucide-react";
import { containers, tunnels } from "@/lib/mock";
import { cn } from "@/lib/format";
import { features } from "@/lib/features";
import { useUiDomains } from "@/lib/edge-data";
import { useServices } from "@/lib/services-store";
import { apiEnabled } from "@/lib/api";

type Item = { label: string; hint: string; href: string; icon: typeof Globe };

const base: Item[] = [
  { label: "Add a site", hint: "Action", href: "/sites/new", icon: Plus },
  { label: "Add a service", hint: "Action", href: "/services/new", icon: Plus },
  { label: "Overview", hint: "Page", href: "/", icon: LayoutGrid },
  { label: "Topology", hint: "Page", href: "/topology", icon: Waypoints },
  { label: "Sites", hint: "Page", href: "/sites", icon: Globe },
  { label: "Services", hint: "Page", href: "/services", icon: Server },
  // Hidden with Docker discovery; see lib/features.ts.
  ...(features.docker ? [{ label: "Containers", hint: "Page", href: "/containers", icon: Boxes }] : []),
  { label: "Tunnels", hint: "Page", href: "/tunnels", icon: Laptop },
  { label: "Settings", hint: "Page", href: "/settings/general", icon: Settings },
  { label: "Users", hint: "Settings", href: "/settings/users", icon: Users },
  { label: "Backups", hint: "Settings", href: "/settings/backups", icon: Settings },
  { label: "Profile", hint: "You", href: "/profile", icon: UserRound },
];

/** Ctrl K: jump to any site, service, page or action. */
export function CommandMenu() {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [cursor, setCursor] = useState(0);
  const router = useRouter();
  const input = useRef<HTMLInputElement>(null);
  const { domains } = useUiDomains();
  const services = useServices((s) => s.items);

  const all = useMemo<Item[]>(
    () => [
      ...base,
      ...domains.flatMap((d) => [
        { label: d.host, hint: "Site", href: `/sites/${d.id}`, icon: Globe },
        { label: `${d.host} in Topology`, hint: "Topology", href: `/topology?site=${d.id}`, icon: Waypoints },
        { label: `${d.host} requests`, hint: "Requests", href: `/sites/${d.id}/requests`, icon: Globe },
        { label: `${d.host} security`, hint: "Security", href: `/sites/${d.id}/security`, icon: Globe },
      ]),
      ...services.map((s) => ({ label: s.name, hint: "Service", href: `/services?open=${s.id}`, icon: Server })),
      // Containers and tunnels are samples; with the engine on, only real things are listed.
      ...(features.docker && !apiEnabled ? containers.map((c) => ({ label: c.name, hint: "Container", href: "/containers", icon: Boxes })) : []),
      ...(apiEnabled ? [] : tunnels.map((t) => ({ label: `${t.developer}’s tunnel`, hint: "Tunnel", href: "/tunnels", icon: Laptop }))),
    ],
    [domains, services],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setOpen((o) => !o);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  const results = useMemo(() => {
    const t = q.trim().toLowerCase();
    return (t ? all.filter((i) => i.label.toLowerCase().includes(t) || i.hint.toLowerCase().includes(t)) : base).slice(0, 9);
  }, [q, all]);

  const go = (i: Item) => {
    setOpen(false);
    setQ("");
    router.push(i.href);
  };

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="flex h-10 items-center gap-2.5 rounded-xl bg-surface px-3.5 text-[13.5px] text-muted transition-colors hover:text-ink sm:w-[260px]"
      >
        <Search size={16} strokeWidth={1.7} />
        <span className="hidden flex-1 text-left sm:inline">Search or jump to</span>
        <kbd className="hidden rounded-md bg-bg px-1.5 text-[11.5px] sm:inline">Ctrl K</kbd>
      </button>

      {open && (
        <div className="fixed inset-0 z-50 flex items-start justify-center bg-ink/20 px-4 pt-[12vh]" onMouseDown={() => setOpen(false)}>
          <div role="dialog" aria-modal="true" aria-label="Search" className="w-full max-w-[560px] overflow-hidden rounded-2xl bg-bg shadow-[0_30px_80px_rgba(17,17,17,0.25)]" onMouseDown={(e) => e.stopPropagation()}>
            <label className="flex h-14 items-center gap-3 border-b border-line px-5">
              <Search size={18} className="text-muted" />
              <span className="sr-only">Search</span>
              <input
                ref={input}
                autoFocus
                value={q}
                placeholder="Site, service, page…"
                className="min-w-0 flex-1 bg-transparent text-[16px] outline-none placeholder:text-faint"
                onChange={(e) => {
                  setQ(e.target.value);
                  setCursor(0);
                }}
                onKeyDown={(e) => {
                  if (e.key === "ArrowDown") {
                    e.preventDefault();
                    setCursor((c) => Math.min(c + 1, results.length - 1));
                  } else if (e.key === "ArrowUp") {
                    e.preventDefault();
                    setCursor((c) => Math.max(c - 1, 0));
                  } else if (e.key === "Enter" && results[cursor]) go(results[cursor]);
                  else if (e.key === "Escape") setOpen(false);
                }}
              />
            </label>
            <ul className="max-h-[380px] overflow-y-auto p-2">
              {results.map((i, k) => (
                <li key={i.label + i.href}>
                  <button
                    type="button"
                    onMouseEnter={() => setCursor(k)}
                    onClick={() => go(i)}
                    className={cn("flex h-11 w-full items-center gap-3 rounded-xl px-3 text-left", k === cursor && "bg-surface")}
                  >
                    <i.icon size={16} className="text-muted" />
                    <span className="min-w-0 flex-1 truncate">{i.label}</span>
                    <span className="text-[12.5px] text-faint">{i.hint}</span>
                    {k === cursor && <CornerDownLeft size={14} className="text-muted" />}
                  </button>
                </li>
              ))}
              {results.length === 0 && <li className="px-3 py-6 text-center text-muted">Nothing matches “{q}”</li>}
            </ul>
          </div>
        </div>
      )}
    </>
  );
}
