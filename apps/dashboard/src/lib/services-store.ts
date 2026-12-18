"use client";

import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { Service } from "./types";
import type { ApiService } from "./api-types";
import { api, apiEnabled } from "./api";
import { toUiService } from "./adapt";
import { useEdgeData } from "./edge-data";
import { siteName } from "./site-address";
import { domains, services as seed } from "./mock";

type Draft = Omit<Service, "id" | "health" | "p95_ms" | "rps" | "series">;

const toApi = (d: Partial<Draft>) => ({ ...d, host_header: d.host_header || undefined });

/**
 * Services every page reads. With the API on, the list mirrors the edge (via EdgeSync) and
 * every change goes to the edge first; without it, the list lives in localStorage.
 */
export const useServices = create<{
  items: Service[];
  add: (d: Draft) => Promise<Service>;
  update: (id: string, patch: Partial<Draft>) => Promise<void>;
  remove: (id: string) => Promise<void>;
}>()(
  persist(
    (set, get) => ({
      items: apiEnabled ? [] : seed,
      add: async (d) => {
        if (apiEnabled) {
          const s = await api.post<ApiService>("/v1/services", toApi(d));
          await useEdgeData.getState().refresh();
          return toUiService(s);
        }
        const s: Service = { ...d, id: `svc_${d.name}_${get().items.length}`, health: "healthy", p95_ms: 0, rps: 0, series: [0, 0] };
        set((st) => ({ items: [...st.items, s] }));
        return s;
      },
      update: async (id, patch) => {
        if (apiEnabled) {
          const cur = useEdgeData.getState().services.find((s) => s.id === id);
          await api.put(`/v1/services/${id}`, { ...cur, ...toApi(patch) });
          await useEdgeData.getState().refresh();
          return;
        }
        set((st) => ({ items: st.items.map((s) => (s.id === id ? { ...s, ...patch } : s)) }));
      },
      remove: async (id) => {
        if (apiEnabled) {
          await api.del(`/v1/services/${id}`);
          await useEdgeData.getState().refresh();
          return;
        }
        set((st) => ({ items: st.items.filter((s) => s.id !== id) }));
      },
    }),
    { name: "ayana-services", skipHydration: true },
  ),
);

if (apiEnabled) {
  useEdgeData.subscribe((st) => useServices.setState({ items: st.services.map(toUiService) }));
}

/** Domains whose routes send traffic to this service. */
export function usedBy(s: { id: string; name: string }): { id: string; host: string }[] {
  if (apiEnabled) {
    const api = useEdgeData.getState();
    const ids = api.services.find((x) => x.id === s.id)?.used_by ?? [];
    return api.domains.filter((d) => ids.includes(d.id)).map((d) => ({ id: d.id, host: siteName(d.host) }));
  }
  return domains.filter((d) => d.upstreams.some((u) => u.id === s.name) || (s.name === "abc-shadow" && d.shadow_mirrors.length > 0));
}

/**
 * A service's address: a URL or host:port. Host names may have underscores: Docker container
 * names and network aliases often do (ycr17_home:80), and the engine accepts them.
 */
export const urlPattern = /^((https?|wss?):\/\/)?([a-z0-9._-]+|\[[0-9a-f:]+\])(:\d{1,5})?(\/.*)?$/i;

/** ws:// and wss:// are accepted too: a WebSocket is an HTTP request that upgrades, so they are kept as http:// and https://. */
export function normalizeUrl(raw: string) {
  const t = raw.trim();
  if (/^wss:\/\//i.test(t)) return `https://${t.slice(6)}`;
  if (/^ws:\/\//i.test(t)) return `http://${t.slice(5)}`;
  return /^https?:\/\//i.test(t) ? t : `http://${t}`;
}
