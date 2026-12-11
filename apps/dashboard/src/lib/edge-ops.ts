"use client";

/*
  The whole edge as one thing: every site and service, the edge-wide timeline, changesets
  that touch several sites at once, backup and restore. With the API on it is the engine's
  /v1/changeset, /v1/edge/snapshots, /v1/backup and /v1/restore; without it, a sample edge
  kept in memory that behaves the same way, so every button works in both.
*/

import { useMemo } from "react";
import { create } from "zustand";
import { api, apiEnabled } from "./api";
import type { ApiBackup, ApiChange, ApiDomain, ApiEdgeSnapshot, ApiEdgeState, ApiService } from "./api-types";
import { useEdgeData } from "./edge-data";
import { domains as mockDomains, services as mockServices } from "./mock";
import { toApiPipeline } from "./adapt";
import { buildGraph, toRoutes } from "@/components/topology/graph";
import { guardsAsSteps } from "@/components/edge-topology/model";
import { ANY_HOST, siteName } from "./site-address";

export const BACKUP_FORMAT = "ayana-backup/1";

/* ---------------- the sample edge ---------------- */

function sampleState(): ApiEdgeState {
  const now = new Date().toISOString();
  const services: ApiService[] = mockServices.map((s) => ({
    id: s.id,
    name: s.name,
    url: s.url,
    health_path: s.health_path,
    interval_s: s.interval_s,
    timeout_s: s.timeout_s,
    skip_tls_verify: s.skip_tls_verify,
    host_header: s.host_header,
    tags: s.tags,
    notes: s.notes,
    health: s.health === "healthy" ? "healthy" : s.health === "down" ? "down" : "unknown",
    breaker_open: s.health === "degraded",
  }));
  const sites: ApiDomain[] = mockDomains.map((d, i) => {
    const g = buildGraph(d);
    return guardsAsSteps({
      id: d.id,
      host: d.host,
      access: i % 3 === 0 ? "tunnel" : "direct",
      aliases: [],
      cert: { mode: i % 3 === 0 ? "none" : "auto" },
      pipeline: toApiPipeline(d.pipeline),
      routes: toRoutes(g.nodes, g.edges),
      placeholder: { kind: "soon" },
      response_sanitizer: d.response_sanitizer.map((r) => ({ ...r })),
      version: 1,
      updated_at: now,
      stats: { rps: d.stats.rps, p95_ms: d.stats.p95_ms, error_pct: d.stats.error_pct, series: d.stats.series },
    });
  });
  return { sites, services };
}

type Sample = { state: ApiEdgeState; snaps: (ApiEdgeSnapshot & { state: ApiEdgeState })[] };

const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

export const useSampleEdge = create<Sample & { record: (summary: string, author?: string) => ApiEdgeSnapshot; replace: (st: ApiEdgeState, summary: string) => ApiEdgeSnapshot }>()((set, get) => {
  const first = sampleState();
  const snap = (id: number, st: ApiEdgeState, summary: string, author = "you", at = new Date()) => ({
    id,
    author,
    summary,
    sites: st.sites.length,
    services: st.services.length,
    created_at: at.toISOString(),
    state: clone(st),
  });
  return {
    state: first,
    snaps: [snap(1, first, "Edge when Ayana first started", "ayana", new Date(Date.now() - 36e5))],
    record: (summary, author = "you") => {
      const s = snap((get().snaps[0]?.id ?? 0) + 1, get().state, summary, author);
      set((x) => ({ snaps: [s, ...x.snaps] }));
      return s;
    },
    replace: (st, summary) => {
      set({ state: clone(st) });
      return get().record(summary);
    },
  };
});

/** The edge state the Topology draws: live from the engine, or the sample edge. */
export function useEdgeState(): { state: ApiEdgeState; loaded: boolean } {
  const liveSites = useEdgeData((s) => s.domains);
  const liveServices = useEdgeData((s) => s.services);
  const loaded = useEdgeData((s) => s.loaded);
  const sample = useSampleEdge((s) => s.state);
  // Checks an edge has not turned into steps yet (it runs an older Ayana) are shown as the
  // steps they become; the engine does the same when it is updated.
  const sites = useMemo(() => liveSites.map(guardsAsSteps), [liveSites]);
  if (!apiEnabled) return { state: sample, loaded: true };
  return { state: { sites, services: liveServices }, loaded };
}

/* ---------------- diff, the same rules as the engine ---------------- */

const comparable = (d: ApiDomain) => {
  const { version, updated_at, stats, ...rest } = d;
  void version;
  void updated_at;
  void stats;
  return JSON.stringify(rest);
};
const comparableSvc = (s: ApiService) => {
  const { health, breaker_open, in_flight, used_by, ...rest } = s as ApiService & { updated_at?: string };
  void health;
  void breaker_open;
  void in_flight;
  void used_by;
  delete (rest as { updated_at?: string }).updated_at;
  return JSON.stringify(rest);
};

export function diffState(cur: ApiEdgeState, next: ApiEdgeState): ApiChange[] {
  const out: ApiChange[] = [];
  const cs = new Map(cur.sites.map((d) => [d.id, d]));
  const ns = new Set(next.sites.map((d) => d.id));
  for (const d of next.sites) {
    const c = cs.get(d.id);
    if (!c) out.push({ kind: "site", id: d.id, name: siteName(d.host), op: "added" });
    else if (comparable(c) !== comparable(d)) out.push({ kind: "site", id: d.id, name: siteName(d.host), op: "changed" });
  }
  for (const d of cur.sites) if (!ns.has(d.id)) out.push({ kind: "site", id: d.id, name: siteName(d.host), op: "removed" });
  const cv = new Map(cur.services.map((s) => [s.id, s]));
  const nv = new Set(next.services.map((s) => s.id));
  for (const s of next.services) {
    const c = cv.get(s.id);
    if (!c) out.push({ kind: "service", id: s.id, name: s.name, op: "added" });
    else if (comparableSvc(c) !== comparableSvc(s)) out.push({ kind: "service", id: s.id, name: s.name, op: "changed" });
  }
  for (const s of cur.services) if (!nv.has(s.id)) out.push({ kind: "service", id: s.id, name: s.name, op: "removed" });
  return out.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "site" ? -1 : 1));
}

/* ---------------- operations ---------------- */

const refresh = () => useEdgeData.getState().refresh();

/** Apply several sites in one step: all of them land, or none. */
export async function applyChangeset(sites: ApiDomain[], summary: string): Promise<void> {
  if (apiEnabled) {
    await api.post("/v1/changeset", { summary, sites });
    await refresh();
    return;
  }
  const st = useSampleEdge.getState();
  const byId = new Map(sites.map((d) => [d.id, d]));
  const next: ApiEdgeState = {
    services: st.state.services,
    sites: st.state.sites.map((d) => (byId.has(d.id) ? { ...byId.get(d.id)!, version: d.version + 1, updated_at: new Date().toISOString(), stats: d.stats } : d)),
  };
  st.replace(next, summary);
}

/** Put "Other sites" on the edge: it takes the hosts no site does, and has no route yet. */
export async function addOtherSites(): Promise<string> {
  if (apiEnabled) {
    const made = await api.post<ApiDomain>("/v1/domains", { host: ANY_HOST });
    await refresh();
    return made.id;
  }
  const st = useSampleEdge.getState();
  const like = st.state.sites[0];
  const made: ApiDomain = {
    id: "other-sites",
    host: ANY_HOST,
    access: "direct",
    aliases: [],
    cert: { mode: "none" },
    pipeline: { ...clone(like.pipeline), tls: { ...like.pipeline.tls, as_step: true } },
    routes: { nodes: [{ id: "router", kind: "router", x: 0, y: 0 }], edges: [] },
    placeholder: { kind: "soon" },
    response_sanitizer: [],
    version: 1,
    updated_at: new Date().toISOString(),
  };
  st.replace({ ...st.state, sites: [...st.state.sites, made] }, "Added Other sites");
  return made.id;
}

export async function listSnapshots(): Promise<ApiEdgeSnapshot[]> {
  if (apiEnabled) return api.get<ApiEdgeSnapshot[]>("/v1/edge/snapshots?limit=200");
  return useSampleEdge.getState().snaps.map(({ state, ...rest }) => (void state, rest));
}

export async function getSnapshot(id: number): Promise<{ snapshot: ApiEdgeSnapshot & { state: ApiEdgeState }; changes: ApiChange[] }> {
  if (apiEnabled) return api.get(`/v1/edge/snapshots/${id}`);
  const st = useSampleEdge.getState();
  const s = st.snaps.find((x) => x.id === id);
  if (!s) throw new Error("That snapshot is gone");
  return { snapshot: clone(s), changes: diffState(st.state, s.state) };
}

export async function takeSnapshot(summary: string): Promise<void> {
  if (apiEnabled) {
    await api.post("/v1/edge/snapshots", { summary });
    return;
  }
  useSampleEdge.getState().record(summary || "Saved by hand");
}

export async function rollbackTo(id: number): Promise<ApiChange[]> {
  if (apiEnabled) {
    const res = await api.post<{ changes: ApiChange[] }>(`/v1/edge/snapshots/${id}/rollback`);
    await refresh();
    return res.changes;
  }
  const st = useSampleEdge.getState();
  const s = st.snaps.find((x) => x.id === id);
  if (!s) throw new Error("That snapshot is gone");
  const changes = diffState(st.state, s.state);
  st.replace(s.state, `Rolled back to #${id}`);
  return changes;
}

export async function downloadBackup(): Promise<{ name: string; text: string }> {
  const at = new Date();
  const stamp = `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")}-${String(at.getHours()).padStart(2, "0")}${String(at.getMinutes()).padStart(2, "0")}`;
  const backup: ApiBackup = apiEnabled
    ? await api.get<ApiBackup>("/v1/backup")
    : { format: BACKUP_FORMAT, created_at: at.toISOString(), state: clone(useSampleEdge.getState().state) };
  return { name: `ayana-backup-${stamp}.json`, text: JSON.stringify(backup, null, 2) };
}

/** Read a backup file. Throws with a readable message when it is not one. */
export function parseBackup(text: string): ApiBackup {
  let b: ApiBackup;
  try {
    b = JSON.parse(text);
  } catch {
    throw new Error("This file is not JSON, so it can’t be an Ayana backup.");
  }
  if (b?.format !== BACKUP_FORMAT || !b.state) throw new Error("This is not an Ayana backup file.");
  return b;
}

/** What restoring would change, checked by the edge without touching anything. */
export async function previewRestore(b: ApiBackup): Promise<ApiChange[]> {
  if (apiEnabled) return (await api.post<{ changes: ApiChange[] }>("/v1/restore?dry_run=1", b)).changes;
  return diffState(useSampleEdge.getState().state, b.state);
}

export async function restore(b: ApiBackup): Promise<void> {
  const when = new Date(b.created_at).toLocaleString([], { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  if (apiEnabled) {
    await api.post("/v1/restore", b);
    await refresh();
    return;
  }
  useSampleEdge.getState().replace(b.state, `Restored backup from ${when}`);
}
