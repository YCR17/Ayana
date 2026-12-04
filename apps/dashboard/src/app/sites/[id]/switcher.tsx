"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { ChevronDown, Search } from "lucide-react";
import { useUiDomains } from "@/lib/edge-data";
import { cn } from "@/lib/format";

/** The domain name is the switcher: click it, type, jump. Keeps the same tab. */
export function DomainSwitcher({ id, host }: { id: string; host: string }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const ref = useRef<HTMLDivElement>(null);
  const path = usePathname();
  const tab = path.split("/").slice(3).join("/");

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", esc);
    };
  }, [open]);

  const { domains } = useUiDomains();
  const found = domains.filter((d) => d.host.includes(q.trim().toLowerCase())).slice(0, 8);

  return (
    <div ref={ref} className="relative min-w-0">
      <button type="button" aria-expanded={open} onClick={() => setOpen((o) => !o)} className="group flex min-w-0 items-center gap-2 text-left">
        <h1 className="truncate text-h1">{host}</h1>
        <ChevronDown size={20} strokeWidth={1.6} className={cn("shrink-0 text-muted transition-transform duration-200 group-hover:text-ink", open && "rotate-180")} />
      </button>
      {open && (
        <div className="absolute top-full left-0 z-30 mt-3 w-[min(360px,80vw)] rounded-xl border border-line bg-bg p-2 shadow-[0_20px_48px_rgba(17,17,17,0.12)]">
          <label className="flex h-11 items-center gap-2.5 border-b border-line px-2.5">
            <Search size={16} className="text-muted" />
            <span className="sr-only">Find a site</span>
            <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find a site" className="min-w-0 flex-1 bg-transparent outline-none placeholder:text-faint" />
          </label>
          <ul className="max-h-[320px] overflow-y-auto pt-1">
            {found.map((d) => (
              <li key={d.id}>
                <Link
                  href={`/sites/${d.id}${tab ? `/${tab}` : ""}`}
                  onClick={() => setOpen(false)}
                  className={cn(
                    "flex h-10 items-center rounded-lg px-2.5 transition-colors duration-150 hover:bg-surface",
                    d.id === id && "font-medium",
                    d.stats.error_pct >= 2 && "text-err",
                  )}
                >
                  {d.host}
                </Link>
              </li>
            ))}
          </ul>
          <Link href="/sites" onClick={() => setOpen(false)} className="mt-1 flex h-10 items-center rounded-lg px-2.5 text-[13px] text-muted transition-colors hover:bg-surface hover:text-ink">
            All {domains.length} sites
          </Link>
        </div>
      )}
    </div>
  );
}
