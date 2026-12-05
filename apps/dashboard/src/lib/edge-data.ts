"use client";

import { useMemo } from "react";
import { create } from "zustand";
import { api, apiEnabled, ApiError } from "./api";
import type { ApiCertificates, ApiDomain, ApiService } from "./api-types";
import { toUiDomain } from "./adapt";
import { domains as mockDomains } from "./mock";
import type { Domain } from "./types";

/** Live data from the control plane, refreshed by <EdgeSync/>. Empty when the API is off. */
export const useEdgeData = create<{
  domains: ApiDomain[];
  services: ApiService[];
  /** certificate state per site, and whether Ayana serves HTTPS itself */
  certs: ApiCertificates | null;
  loaded: boolean;
  error: string | null;
  refresh: () => Promise<void>;
}>()((set) => ({
  domains: [],
  services: [],
  certs: null,
  loaded: false,
  error: null,
  refresh: async () => {
    if (!apiEnabled) return;
    try {
      const [domains, services, certs] = await Promise.all([
        api.get<ApiDomain[]>("/v1/domains"),
        api.get<ApiService[]>("/v1/services"),
        // An older engine has no certificates endpoint; the rest still works.
        api.get<ApiCertificates>("/v1/certificates").catch(() => null),
      ]);
      // An older engine sends a site's empty route lists as null: read them as empty.
      const lists = (d: ApiDomain): ApiDomain => (d.routes?.nodes && d.routes.edges ? d : { ...d, routes: { ...d.routes, nodes: d.routes?.nodes ?? [], edges: d.routes?.edges ?? [] } });
      set({ domains: (domains ?? []).map(lists), services: services ?? [], certs, loaded: true, error: null });
    } catch (e) {
      set({ loaded: true, error: e instanceof ApiError ? e.message : String(e) });
    }
  },
}));

/** Every domain in the dashboard's shape: from the API when it is on, else the samples. */
export function useUiDomains(): { domains: Domain[]; loaded: boolean; error: string | null } {
  const { domains, services, certs, loaded, error } = useEdgeData();
  const ui = useMemo(() => {
    if (!apiEnabled) return mockDomains;
    const byId = new Map((certs?.certificates ?? []).map((c) => [c.site_id, c]));
    return domains.map((d) => toUiDomain(d, services, byId.get(d.id)));
  }, [domains, services, certs]);
  return { domains: ui, loaded: apiEnabled ? loaded : true, error };
}

export function useUiDomain(id: string) {
  const { domains, loaded, error } = useUiDomains();
  return { domain: domains.find((d) => d.id === id), loaded, error };
}
