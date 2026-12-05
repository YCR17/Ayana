"use client";

/*
  Where the Topology map keeps its layout: item positions and loose steps not connected yet.
  On the edge (PUT /v1/ui/topology) so every browser sees the same map; in this browser's
  storage when the API is off or the edge has no layout store yet.
*/

import { api, apiEnabled, ApiError } from "./api";
import type { Draft } from "@/components/edge-topology/model";
import type { ApiDomain } from "./api-types";

/**
 * `placed`: the sites and destinations put on the map (canvas ids, "site:ID" and "t:KEY").
 * Things added elsewhere (Add site, Add service, a tunnel connecting) stay off the map until
 * someone adds them here. Missing in layouts saved before it existed: then everything that
 * exists counts as placed, so an old map looks the same.
 */
export type TopoLayout = {
  positions: Record<string, { x: number; y: number }>;
  drafts: Draft[];
  placed?: string[];
  /** text notes on the map; their positions are under "note:ID" in positions */
  notes?: TopoNote[];
  /** named frames around sites and destinations (canvas ids) */
  groups?: TopoGroup[];
  /** saved routes, to paste into any site */
  templates?: RouteTemplate[];
  /**
   * group blocks: named boxes that hold steps (and so their cables) and fold into one small box.
   * Only how the map looks: traffic is the same. Folded, its place is under "block:ID".
   */
  blocks?: TopoBlock[];
};

export type TopoNote = { id: string; text: string };
export type TopoGroup = { id: string; name: string; members: string[] };
/**
 * w, h: the size it was pulled to by its corners (it always fits its steps); its place is under
 * "block:ID". ins, outs: its ports, each a dot outside and one inside (missing: one of each);
 * a port that has cables is a port step (`node`) in the routes of `site`, the one site whose
 * steps cable through the block.
 */
export type TopoBlock = {
  id: string;
  name: string;
  members: string[];
  collapsed?: boolean;
  w?: number;
  h?: number;
  site?: string;
  ins?: TopoPort[];
  outs?: TopoPort[];
  /**
   * cables drawn inside the block while it belongs to no site yet (between its ports and loose
   * steps): only a design. They become real cables in a site's routes once the block is
   * cabled to that site.
   */
  wires?: TopoWire[];
};
/** name: what the person called it ("api", "admin"); missing: "in", "in 2"… */
export type TopoPort = { id: string; node?: string; name?: string };
/** A design cable: canvas ids ("draft:ID", "block:ID", "in:SITE:NODE") and their dots. */
export type TopoWire = { id: string; from: string; to: string; fromHandle?: string | null; toHandle?: string | null };
export type RouteTemplate = { id: string; name: string; routes: ApiDomain["routes"] };

const KEY = "ayana-topology-layout";
const empty: TopoLayout = { positions: {}, drafts: [] };

const shape = (v: Partial<TopoLayout>): TopoLayout => ({
  positions: v.positions ?? {},
  drafts: v.drafts ?? [],
  ...(Array.isArray(v.placed) ? { placed: v.placed } : {}),
  notes: Array.isArray(v.notes) ? v.notes : [],
  groups: Array.isArray(v.groups) ? v.groups : [],
  templates: Array.isArray(v.templates) ? v.templates : [],
  blocks: Array.isArray(v.blocks) ? v.blocks : [],
});

function local(): TopoLayout {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "null");
    return v && typeof v === "object" ? shape(v) : empty;
  } catch {
    return empty;
  }
}

export async function loadLayout(): Promise<TopoLayout> {
  if (apiEnabled) {
    try {
      const v = await api.get<TopoLayout>("/v1/ui/topology");
      return shape(v);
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
