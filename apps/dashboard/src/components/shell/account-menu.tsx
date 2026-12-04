"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { LogOut, Settings, UserRound, Users } from "lucide-react";
import { initials, useSession } from "@/lib/session";

export function AccountMenu() {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const me = useSession((s) => s.user);
  const logout = useSession((s) => s.logout);
  const router = useRouter();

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

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        aria-label={me ? `Account: ${me.name}` : "Account"}
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="grid size-10 place-items-center rounded-full transition-colors hover:bg-surface"
      >
        <span className="grid size-8 place-items-center rounded-full bg-ink text-[12.5px] font-medium text-white">{initials(me?.name)}</span>
      </button>
      {open && (
        <div className="absolute top-full right-0 z-30 mt-2 w-64 rounded-2xl border border-line bg-bg p-2 shadow-[0_20px_48px_rgba(17,17,17,0.12)]">
          <div className="px-3 pt-2 pb-3">
            <p className="truncate font-medium">{me?.name}</p>
            <p className="truncate text-[13px] text-muted">
              @{me?.username} · {me?.email}
            </p>
          </div>
          <div className="h-px bg-line" />
          {[
            { href: "/profile", label: "Profile", icon: UserRound },
            { href: "/settings/users", label: "Users", icon: Users },
            { href: "/settings/general", label: "Settings", icon: Settings },
          ].map(({ href, label, icon: Icon }) => (
            <Link key={href} href={href} onClick={() => setOpen(false)} className="mt-1 flex h-10 items-center gap-2.5 rounded-xl px-3 transition-colors hover:bg-surface">
              <Icon size={16} className="text-muted" /> {label}
            </Link>
          ))}
          <div className="my-1 h-px bg-line" />
          <button
            type="button"
            onClick={() => {
              setOpen(false);
              void logout().then(() => router.replace("/login"));
            }}
            className="flex h-10 w-full items-center gap-2.5 rounded-xl px-3 text-left transition-colors hover:bg-surface"
          >
            <LogOut size={16} className="text-muted" /> Sign out
          </button>
        </div>
      )}
    </div>
  );
}
