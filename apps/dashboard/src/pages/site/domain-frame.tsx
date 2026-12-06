"use client";

import { createContext, useContext } from "react";
import { Link } from "@/lib/nav";
import type { Domain } from "@/lib/types";
import { useUiDomain } from "@/lib/edge-data";
import { DomainTabs } from "./tabs";
import { DomainSwitcher } from "./switcher";
import { DomainMenu } from "./domain-menu";

const Ctx = createContext<Domain | null>(null);

/** The domain every tab works on: from the API when it is on, else the samples. */
export function useCurrentDomain(): Domain {
  const d = useContext(Ctx);
  if (!d) throw new Error("useCurrentDomain outside DomainFrame");
  return d;
}

export function DomainFrame({ id, children }: { id: string; children: React.ReactNode }) {
  const { domain, loaded, error } = useUiDomain(id);

  if (!domain) {
    return (
      <div className="page">
        {!loaded ? (
          <div className="flex flex-col gap-4" aria-busy="true">
            <div className="h-9 w-72 animate-pulse rounded-lg bg-surface" />
            <div className="h-[420px] animate-pulse rounded-2xl bg-surface" />
          </div>
        ) : (
          <>
            <h1 className="text-h1">{error ? "The edge is not answering" : "No such site"}</h1>
            <p className="mt-2 text-muted">{error ?? `There is no site with the id “${id}” on this edge.`}</p>
            <Link href="/sites" className="btn btn--primary mt-6">
              All sites
            </Link>
          </>
        )}
      </div>
    );
  }

  return (
    <Ctx.Provider value={domain}>
      <div className="flex min-h-[calc(100vh-var(--topbar))] flex-col">
        <div className="flex flex-wrap items-end justify-between gap-x-8 border-b border-line px-5 pt-8 md:px-8">
          <div className="flex min-w-0 items-center gap-1 pb-4">
            <DomainSwitcher id={domain.id} host={domain.host} />
            <DomainMenu />
          </div>
          <DomainTabs id={domain.id} />
        </div>
        {children}
      </div>
    </Ctx.Provider>
  );
}
