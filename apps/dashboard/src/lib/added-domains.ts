"use client";

import { create } from "zustand";
import { persist } from "zustand/middleware";

export type TargetKind = "later" | "container" | "url" | "balance";
export type CertKind = "auto" | "internal" | "wildcard" | "upload" | "none";

/** How traffic reaches Ayana: through a tunnel (cloudflared), straight from the internet, or only on this network. */
export type AccessKind = "tunnel" | "direct" | "local";

export interface NewDomain {
  host: string;
  access?: AccessKind;
  aliases: string[];
  cert: CertKind;
  /** "container" means one registered service (kept for compatibility with the hidden Docker path) */
  target: TargetKind;
  containers: { name: string; weight: number }[];
  url?: string;
  /** what visitors see while no target is set */
  placeholder: "soon" | "404" | "redirect";
  redirect?: string;
  firewall: "off" | "watch" | "block";
  rateLimit?: number;
  login: "none" | "basic" | "api_key";
  hideErrors: boolean;
}

/** Domains added in this session, kept in localStorage until the control plane API exists. */
export const useAddedDomains = create<{ items: NewDomain[]; add: (d: NewDomain) => void }>()(
  persist(
    (set) => ({
      items: [],
      add: (d) => set((s) => ({ items: [d, ...s.items] })),
    }),
    { name: "ayana-added-domains", skipHydration: true },
  ),
);
