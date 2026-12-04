"use client";

/*
  Where the Topology map keeps its layout: item positions and loose steps not connected yet.
  On the edge (PUT /v1/ui/topology) so every browser sees the same map; in this browser's
  storage when the API is off or the edge has no layout store yet.
*/

import { api, apiEnabled, ApiError } from "./api";
import type { Draft } from "@/components/edge-topology/model";

export type TopoLayout = { positions: Record<string, { x: number; y: number }>; drafts: Draft[] };

const KEY = "ayana-topology-layout";
const empty: TopoLayout = { positions: {}, drafts: [] };

function local(): TopoLayout {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "null");
    return v && typeof v === "object" ? { positions: v.positions ?? {}, drafts: v.drafts ?? [] } : empty;
  } catch {
    return empty;
  }
}

export async function loadLayout(): Promise<TopoLayout> {
  if (apiEnabled) {
    try {
      const v = await api.get<TopoLayout>("/v1/ui/topology");
      return { positions: v.positions ?? {}, drafts: v.drafts ?? [] };
    } catch (e) {
      // 404: nothing stored yet, or an edge without the layout store.
      if (!(e instanceof ApiError) || e.status !== 404) throw e;
    }
  }
  return local();
}

/** Saves the layout; says where it went, so the page can tell the person. */
export async function saveLayout(l: TopoLayout): Promise<"edge" | "browser"> {
  localStorage.setItem(KEY, JSON.stringify(l));
  if (!apiEnabled) return "browser";
  try {
    await api.put("/v1/ui/topology", l);
    return "edge";
  } catch (e) {
    if (e instanceof ApiError && (e.status === 404 || e.status === 405)) return "browser";
    throw e;
  }
}
