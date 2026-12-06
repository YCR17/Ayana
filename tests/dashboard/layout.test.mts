// Where the Topology map puts things when it arranges them itself (and what "Tidy up" goes back
// to): steps of one route in a straight row, columns that leave room for a cable, each
// destination right of the last step that sends to it (not all lined up at the far edge), and
// nothing on top of anything else.
//
//   node --test tests/dashboard/          (Node 22.18+ reads TypeScript as is)

import { test } from "node:test";
import assert from "node:assert/strict";
import { analyse, filterMap, firewallOf, layout, routeSteps } from "../../apps/dashboard/src/components/edge-topology/model.ts";

type Step = { id: string; kind: string; [k: string]: unknown };

/** A site whose route is router → steps in a row → one address. */
function chain(id: string, steps: number, address: string): any {
  const nodes: Step[] = [{ id: "router", kind: "router", x: 0, y: 0 }];
  const edges: { id: string; from: string; to: string }[] = [];
  let from = "router";
  for (let i = 1; i <= steps; i++) {
    nodes.push({ id: `h${i}`, kind: "headers", x: 0, y: 0 });
    edges.push({ id: `e${i}`, from, to: `h${i}` });
    from = `h${i}`;
  }
  nodes.push({ id: "end", kind: "upstream", address, x: 0, y: 0 });
  edges.push({ id: "last", from, to: "end" });
  return { id, host: `${id}.example.com`, routes: { nodes, edges }, placeholder: { kind: "soon" } };
}

const arrange = (sites: any[], positions: Record<string, { x: number; y: number }> = {}, order?: string[]) => {
  const state = { sites, services: [] } as any;
  const keys = new Set(analyse(state).targets.keys());
  return layout(state, { expanded: new Set(sites.map((s) => s.id)), visibleSites: new Set(sites.map((s) => s.id)), visibleTargets: keys, focus: null, positions, order }).nodes;
};

// The sizes the layout assumes before the browser has measured anything.
const size = (type: string) => (type === "site" ? { w: 250, h: 84 } : type === "target" ? { w: 236, h: 64 } : { w: 180, h: 48 });
const box = (n: any) => ({ x: n.position.x, y: n.position.y, ...size(n.type) });
const byType = (nodes: any[], type: string) => nodes.filter((n) => n.type === type);

test("steps of one route sit in one straight row, with room for a cable between them", () => {
  const nodes = arrange([chain("a", 4, "http://a.internal:80")]);
  const steps = byType(nodes, "inner").sort((p, q) => p.position.x - q.position.x);
  assert.equal(steps.length, 4);
  assert.equal(new Set(steps.map((n) => n.position.y)).size, 1, "one row");
  for (let i = 1; i < steps.length; i++) {
    const gap = steps[i].position.x - (steps[i - 1].position.x + size("inner").w);
    assert.ok(gap >= 60, `a cable needs room: only ${gap}px between step ${i} and ${i + 1}`);
  }
});

test("a short route is not stretched out to the end of the longest one", () => {
  const nodes = arrange([chain("long", 6, "http://long.internal:80"), chain("short", 1, "http://short.internal:80")]);
  const targets = byType(nodes, "target");
  const longT = targets.find((n) => n.data.target.sub.includes("long"))!;
  const shortT = targets.find((n) => n.data.target.sub.includes("short"))!;
  assert.ok(shortT.position.x < longT.position.x - 300, `short at ${shortT.position.x}, long at ${longT.position.x}`);
});

test("a destination sits right of the last step that sends to it, at that step's height", () => {
  const nodes = arrange([chain("a", 3, "http://a.internal:80"), chain("b", 2, "http://b.internal:80")]);
  for (const id of ["a", "b"]) {
    const last = byType(nodes, "inner")
      .filter((n) => n.data.siteId === id)
      .sort((p, q) => q.position.x - p.position.x)[0];
    const t = byType(nodes, "target").find((n) => n.data.target.sub.includes(`${id}.internal`))!;
    assert.ok(t.position.x >= last.position.x + size("inner").w + 60, `${id}: the cable runs backwards or has no room`);
    const lastMid = last.position.y + size("inner").h / 2;
    const tMid = t.position.y + size("target").h / 2;
    assert.ok(Math.abs(lastMid - tMid) < 80, `${id}: destination is ${Math.abs(lastMid - tMid)}px off its step`);
  }
});

test("steps of the same depth share a column across sites", () => {
  const nodes = arrange([chain("a", 3, "http://a.internal:80"), chain("b", 3, "http://b.internal:80")]);
  const xs = (id: string) => byType(nodes, "inner").filter((n) => n.data.siteId === id).map((n) => n.position.x).sort((p, q) => p - q);
  assert.deepEqual(xs("a"), xs("b"));
});

test("nothing is drawn on top of anything else", () => {
  const nodes = arrange([chain("a", 5, "http://shared.internal:80"), chain("b", 2, "http://shared.internal:80"), chain("c", 0, "http://c.internal:80"), chain("d", 3, "http://d.internal:80")]);
  const boxes = nodes.map((n) => ({ id: n.id, ...box(n) }));
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      const p = boxes[i];
      const q = boxes[j];
      const apart = p.x + p.w <= q.x || q.x + q.w <= p.x || p.y + p.h <= q.y || q.y + q.h <= p.y;
      assert.ok(apart, `${p.id} overlaps ${q.id}`);
    }
  }
});

test("a destination two sites share goes past the longer of their routes", () => {
  const nodes = arrange([chain("a", 5, "http://shared.internal:80"), chain("b", 1, "http://shared.internal:80")]);
  const t = byType(nodes, "target");
  assert.equal(t.length, 1);
  const rightmost = Math.max(...byType(nodes, "inner").map((n) => n.position.x + size("inner").w));
  assert.ok(t[0].position.x >= rightmost + 60);
});

test("what you placed by hand stays where it is", () => {
  const sites = [chain("a", 2, "http://a.internal:80")];
  const [key] = [...analyse({ sites, services: [] } as any).targets.keys()];
  const nodes = arrange(sites, { [`t:${key}`]: { x: 5000, y: 700 } });
  const t = byType(nodes, "target")[0];
  assert.deepEqual(t.position, { x: 5000, y: 700 });
});

const where = (nodes: any[], match: (n: any) => boolean) => Object.fromEntries(nodes.filter(match).map((n) => [n.id, `${n.position.x},${n.position.y}`]));
const ofSites = (ids: string[]) => (n: any) => ids.some((id) => n.id === `site:${id}` || n.id.startsWith(`in:${id}:`) || n.data?.target?.sub?.includes(`${id}.internal`));

test("a site added later goes below the others and nothing else moves", () => {
  const a = chain("a", 3, "http://a.internal:80");
  const b = chain("b", 2, "http://b.internal:80");
  const before = arrange([a, b], {}, ["site:a", "site:b"]);

  // The server lists the newcomer first (its name sorts first), but it was put on the map last.
  const fresh = chain("0new", 4, "http://0new.internal:80");
  const after = arrange([fresh, a, b], {}, ["site:a", "site:b", "site:0new"]);

  assert.deepEqual(where(after, ofSites(["a", "b"])), where(before, ofSites(["a", "b"])), "the sites that were there moved");
  const lowest = Math.max(...byType(before, "site").map((n) => n.position.y));
  assert.ok(after.find((n) => n.id === "site:0new")!.position.y > lowest, "the new site is not below the others");
});

test("a site put on the map by hand, in free space, moves nothing else", () => {
  const a = chain("a", 3, "http://a.internal:80");
  const b = chain("b", 2, "http://b.internal:80");
  const before = arrange([a, b], {}, ["site:a", "site:b"]);
  const fresh = chain("c", 2, "http://c.internal:80");
  const below = Math.max(...before.map((n) => n.position.y + 200));
  const after = arrange([a, b, fresh], { "site:c": { x: 0, y: below } }, ["site:a", "site:b", "site:c"]);
  assert.deepEqual(where(after, ofSites(["a", "b"])), where(before, ofSites(["a", "b"])));
});

/* ---------------- the tag buttons and the search box ---------------- */

const service = (id: string, tags: string[]) => ({ id, name: id, url: `http://${id}.internal:80`, health_path: "/", interval_s: 10, timeout_s: 3, skip_tls_verify: false, tags });
const viaService = (id: string, svc: string, middle: Step[] = []): any => {
  const nodes: Step[] = [{ id: "router", kind: "router", x: 0, y: 0 }, ...middle, { id: "end", kind: "upstream", service_id: svc, x: 0, y: 0 }];
  const ids = ["router", ...middle.map((m) => m.id), "end"];
  const edges = ids.slice(1).map((to, i) => ({ id: `e${i}`, from: ids[i], to }));
  return { id, host: `${id}.example.com`, routes: { nodes, edges }, placeholder: { kind: "soon" } };
};
const filtered = (sites: any[], services: any[], tag: string | null, q = "") => {
  const state = { sites, services } as any;
  const { targets, links } = analyse(state);
  const onMap = { sites: new Set<string>(sites.map((s) => s.id)), targets: new Set<string>(targets.keys()) };
  return filterMap(state, targets, links, onMap, q, tag);
};

test("a tag brings the sites that use the tagged services, with their steps", () => {
  const sites = [viaService("a", "svc_web", [{ id: "h", kind: "headers", x: 0, y: 0 }]), viaService("b", "svc_other")];
  const out = filtered(sites, [service("svc_web", ["prod"]), service("svc_other", ["lab"])], "prod");
  assert.deepEqual([...out.visibleSites], ["a"]);
  assert.deepEqual([...out.visibleTargets], ["svc:svc_web"]);
});

test("a switched-off step does not hide the site that uses a tagged service", () => {
  // The route is cut at a step that blocks everything, so no traffic reaches the service: the site still uses it.
  const sites = [viaService("a", "svc_web", [{ id: "h", kind: "headers", state: "block", x: 0, y: 0 }])];
  const out = filtered(sites, [service("svc_web", ["prod"])], "prod");
  assert.deepEqual([...out.visibleSites], ["a"]);
});

test("a search for a site brings the destinations it names", () => {
  const sites = [viaService("shop", "svc_web"), viaService("blog", "svc_other")];
  const out = filtered(sites, [service("svc_web", []), service("svc_other", [])], null, "shop");
  assert.deepEqual([...out.visibleSites], ["shop"]);
  assert.deepEqual([...out.visibleTargets], ["svc:svc_web"]);
});

/* ---------------- what a site's page says about its routes ---------------- */

test("a destination behind steps is still a destination, and the firewall is read from its step", () => {
  const step = (id: string, kind: string, more: object = {}) => ({ id, kind, x: 0, y: 0, ...more });
  const site = viaService("a", "svc_web", [step("c", "cache"), step("fw", "firewall", { waf: { mode: "prevention" } })]);

  // The service is not cabled to the router, but is reached through two steps.
  const { links } = analyse({ sites: [site], services: [service("svc_web", [])] } as any);
  assert.equal(links.length, 1);
  assert.deepEqual(
    routeSteps(site).map((n: any) => n.id),
    ["c", "fw"],
    "the steps in the order a request meets them",
  );

  assert.equal(firewallOf(site), "prevention");
  site.routes.nodes.find((n: any) => n.id === "fw").state = "pass";
  assert.equal(firewallOf(site), "off");
  assert.equal(firewallOf(viaService("b", "svc_web")), null, "no firewall step");
});
