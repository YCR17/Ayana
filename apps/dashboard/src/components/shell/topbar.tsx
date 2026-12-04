"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { Menu } from "lucide-react";
import { CommandMenu } from "./command";
import { AccountMenu } from "./account-menu";
import { useUiDomains } from "@/lib/edge-data";

const labels: Record<string, string> = {
  sites: "Sites",
  topology: "Topology",
  containers: "Containers",
  services: "Services",
  tunnels: "Tunnels",
  settings: "Settings",
  profile: "Profile",
};

const settingsLabels: Record<string, string> = {
  general: "General",
  users: "Users",
  alerts: "Alerts",
  certificates: "Certificates",
  routing: "Routing defaults",
  storage: "Storage",
  backups: "Backups",
};

function crumbs(path: string, domains: { id: string; host: string }[]): { label: string; href?: string }[] {
  const parts = path.split("/").filter(Boolean);
  if (parts.length === 0) return [{ label: "Overview" }];
  if (parts[0] === "sites" && parts[1] === "new") return [{ label: "Sites", href: "/sites" }, { label: "Add site" }];
  if (parts[0] === "services" && parts[1] === "new") return [{ label: "Services", href: "/services" }, { label: "Add service" }];
  if (parts[0] === "settings" && parts[1]) return [{ label: "Settings", href: "/settings/general" }, { label: settingsLabels[parts[1]] ?? parts[1] }];
  if (parts[0] === "sites" && parts[1]) {
    const d = domains.find((x) => x.id === parts[1]);
    return [{ label: "Sites", href: "/sites" }, { label: d?.host ?? parts[1] }];
  }
  return [{ label: labels[parts[0]] ?? parts[0] }];
}

export function Topbar({ menuOpen, onMenu }: { menuOpen: boolean; onMenu: () => void }) {
  const path = usePathname();
  const { domains } = useUiDomains();
  const items = crumbs(path, domains);

  return (
    <header className="sticky top-0 z-20 flex h-[var(--topbar)] items-center justify-between gap-4 border-b border-line bg-bg px-4 md:px-8">
      <div className="flex min-w-0 items-center gap-2">
        <button
          type="button"
          onClick={onMenu}
          aria-expanded={menuOpen}
          aria-controls="sidebar"
          aria-label="Menu"
          className="btn btn--quiet -ml-1 size-10 px-0 min-[900px]:hidden"
        >
          <Menu size={18} />
        </button>
        <nav aria-label="Breadcrumb" className="flex min-w-0 items-center gap-2 text-[14px]">
          {items.map((c, i) => (
            <span key={i} className="flex min-w-0 items-center gap-2">
              {i > 0 && <span className="text-faint">/</span>}
              {c.href ? (
                <Link href={c.href} className="link hidden text-muted hover:text-ink sm:inline">
                  {c.label}
                </Link>
              ) : (
                <span className="truncate font-medium">{c.label}</span>
              )}
            </span>
          ))}
        </nav>
      </div>

      <div className="flex shrink-0 items-center gap-3">
        <CommandMenu />
        <AccountMenu />
      </div>
    </header>
  );
}
