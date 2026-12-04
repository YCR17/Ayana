"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { Bell, Database, HardDrive, Lock, Route, Server, Users, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/format";

export const settingsPages: { href: string; label: string; icon: LucideIcon }[] = [
  { href: "/settings/general", label: "General", icon: Server },
  { href: "/settings/users", label: "Users", icon: Users },
  { href: "/settings/alerts", label: "Alerts", icon: Bell },
  { href: "/settings/certificates", label: "Certificates", icon: Lock },
  { href: "/settings/routing", label: "Routing defaults", icon: Route },
  { href: "/settings/storage", label: "Storage", icon: Database },
  { href: "/settings/backups", label: "Backups", icon: HardDrive },
];

/** The settings pages: a column on wide screens, a scrolling row on narrow ones. */
export function SettingsNav() {
  const path = usePathname();
  return (
    <nav aria-label="Settings" className="flex gap-1 overflow-x-auto lg:sticky lg:top-[calc(var(--topbar)+24px)] lg:flex-col lg:overflow-visible">
      {settingsPages.map(({ href, label, icon: Icon }) => {
        const on = path === href;
        return (
          <Link
            key={href}
            href={href}
            aria-current={on ? "page" : undefined}
            className={cn("flex h-10 shrink-0 items-center gap-3 rounded-xl px-3 text-[14px] whitespace-nowrap transition-colors", on ? "bg-ink text-white" : "text-ink-2 hover:bg-surface")}
          >
            <Icon size={16} strokeWidth={1.6} />
            {label}
          </Link>
        );
      })}
    </nav>
  );
}
