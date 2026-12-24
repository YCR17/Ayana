"use client";

import { Link, usePathname } from "@/lib/nav";
import { Boxes, FolderClosed, Globe, Laptop, LayoutGrid, Server, Settings, Waypoints, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/format";
import { features } from "@/lib/features";
import { Logo } from "./logo";

const main: { href: string; label: string; icon: LucideIcon }[] = [
  { href: "/", label: "Overview", icon: LayoutGrid },
  { href: "/topology", label: "Topology", icon: Waypoints },
  { href: "/sites", label: "Sites", icon: Globe },
  { href: "/services", label: "Services", icon: Server },
  // Hidden with Docker discovery; see lib/features.ts.
  ...(features.docker ? [{ href: "/containers", label: "Containers", icon: Boxes }] : []),
  { href: "/tunnels", label: "Tunnels", icon: Laptop },
  { href: "/files", label: "Files", icon: FolderClosed },
];

function RailItem({ href, label, icon: Icon, active }: { href: string; label: string; icon: LucideIcon; active: boolean }) {
  return (
    <Link
      href={href}
      aria-current={active ? "page" : undefined}
      className={cn("group flex flex-col items-center gap-1.5 py-1 transition-colors duration-150", active ? "text-white" : "text-[#8f8f8a] hover:text-white")}
    >
      <span
        className={cn(
          "grid h-9 w-12 place-items-center rounded-xl transition-[background-color,transform] duration-150",
          active ? "bg-white text-ink" : "group-hover:-translate-y-px group-hover:bg-white/[0.08]",
        )}
      >
        <Icon size={19} strokeWidth={1.6} />
      </span>
      <span className="text-[11.5px] leading-none">{label}</span>
    </Link>
  );
}

/** A slim dark rail: sections only, never data. Sites live on their own searchable page. */
export function Sidebar({ open }: { open: boolean }) {
  const path = usePathname();
  const isActive = (href: string) => (href === "/" ? path === "/" : path.startsWith(href));

  return (
    <aside
      id="sidebar"
      className={cn(
        "fixed inset-y-0 left-0 z-40 flex w-[var(--sidebar)] flex-col items-center bg-[#141414] py-4 transition-transform duration-200 ease-[cubic-bezier(.2,.8,.2,1)] min-[900px]:translate-x-0",
        open ? "translate-x-0" : "-translate-x-full",
      )}
    >
      <Link href="/" aria-label="Ayana overview" className="mb-8 text-white">
        <Logo invert mark />
      </Link>

      <nav aria-label="Main" className="flex flex-col gap-4">
        {main.map((i) => (
          <RailItem key={i.href} {...i} active={isActive(i.href)} />
        ))}
      </nav>

      <nav aria-label="Account" className="mt-auto">
        <RailItem href="/settings" label="Settings" icon={Settings} active={isActive("/settings")} />
      </nav>
    </aside>
  );
}
