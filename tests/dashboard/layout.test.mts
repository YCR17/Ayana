// Where the Topology map puts things when it arranges them itself (and what "Tidy up" goes back
// to): steps of one route in a straight row, columns that leave room for a cable, each
// destination right of the last step that sends to it (not all lined up at the far edge), and
// nothing on top of anything else.
//
//   node --test tests/dashboard/          (Node 22.18+ reads TypeScript as is)

import { test } from "node:test";
import assert from "node:assert/strict";
import { analyse, layout } from "../../apps/dashboard/src/components/edge-topology/model.ts";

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

const arrange = (sites: any[], positions: Record<string, { x: number; y: number }> = {}) => {
  const state = { sites, services: [] } as any;
  const keys = new Set(analyse(state).targets.keys());
  return layout(state, { expanded: new Set(sites.map((s) => s.id)), visibleSites: new Set(sites.map((s) => s.id)), visibleTargets: keys, focus: null, positions }).nodes;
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
