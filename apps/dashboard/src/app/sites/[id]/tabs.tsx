"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { cn } from "@/lib/format";

export function DomainTabs({ id }: { id: string }) {
  const path = usePathname();
  const tabs = [
    { href: `/sites/${id}`, label: "Overview" },
    { href: `/sites/${id}/requests`, label: "Requests" },
    { href: `/sites/${id}/security`, label: "Security" },
    { href: `/sites/${id}/history`, label: "History" },
  ];

  return (
    <nav aria-label="Site sections" className="flex shrink-0 gap-6">
      {tabs.map((t) => {
        // The error-rule editor is reached from the Clean errors check, so it lights Overview.
        const active = path === t.href || (t.label === "Overview" && path.endsWith("/sanitizer"));
        return (
          <Link
            key={t.href}
            href={t.href}
            aria-current={active ? "page" : undefined}
            className={cn("relative pb-4 text-[14px] transition-colors duration-150", active ? "font-medium text-ink" : "text-muted hover:text-ink")}
          >
            {t.label}
            <span
              aria-hidden
              className={cn("absolute inset-x-0 -bottom-px h-0.5 origin-left bg-ink transition-transform duration-200", active ? "scale-x-100" : "scale-x-0")}
            />
          </Link>
        );
      })}
    </nav>
  );
}
