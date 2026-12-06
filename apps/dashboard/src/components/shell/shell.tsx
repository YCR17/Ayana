"use client";

import { useEffect, useState } from "react";
import { usePathname, useRouter } from "@/lib/nav";
import { cn } from "@/lib/format";
import { useServices } from "@/lib/services-store";
import { useAddedDomains } from "@/lib/added-domains";
import { apiEnabled } from "@/lib/api";
import { useSession } from "@/lib/session";
import { Sidebar } from "./sidebar";
import { Topbar } from "./topbar";
import { EdgeSync } from "./edge-sync";

// Pages anyone may open without signing in.
const open = (path: string) => path === "/login";

/* Sidebar is fixed from 900px up; below that it slides in over the page from the menu button. */
export function Shell({ children }: { children: React.ReactNode }) {
  const path = usePathname();
  const router = useRouter();
  const status = useSession((s) => s.status);
  // The menu belongs to the page it was opened on, so navigating closes it.
  const [openOn, setOpenOn] = useState<string | null>(null);
  const menuOpen = openOn === path;
  const setOpen = (next: boolean | ((o: boolean) => boolean)) => setOpenOn((typeof next === "function" ? next(menuOpen) : next) ? path : null);

  // Restore what this browser keeps, then ask the edge who is signed in.
  useEffect(() => {
    void Promise.resolve(useSession.persist.rehydrate()).then(() => useSession.getState().check());
    if (apiEnabled) return; // the edge is the source of truth
    void useServices.persist.rehydrate();
    void useAddedDomains.persist.rehydrate();
  }, []);

  // Not signed in (or nobody set up yet): to the sign-in page, and back afterwards.
  useEffect(() => {
    if ((status === "setup" || status === "signed-out" || status === "offline") && !open(path)) router.replace(`/login?next=${encodeURIComponent(path)}`);
  }, [status, path, router]);

  if (open(path)) return <main id="main">{children}</main>;
  if (status !== "signed-in")
    return (
      <div aria-busy="true" className="grid min-h-screen place-items-center">
        <span className="spinner" role="status" aria-label="Loading" />
      </div>
    );

  return (
    <>
      <Sidebar open={menuOpen} />
      <div
        aria-hidden
        onClick={() => setOpen(false)}
        className={cn("fixed inset-0 z-30 bg-ink/20 transition-opacity duration-200 min-[900px]:hidden", menuOpen ? "opacity-100" : "pointer-events-none opacity-0")}
      />
      <div className="flex min-h-full flex-col min-[900px]:pl-[var(--sidebar)]">
        <Topbar menuOpen={menuOpen} onMenu={() => setOpen((o) => !o)} />
        <EdgeSync />
        <main id="main" className="relative flex-1">
          {children}
        </main>
      </div>
    </>
  );
}
