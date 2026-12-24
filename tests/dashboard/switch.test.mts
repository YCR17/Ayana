// The switch step on the map: where it points when added, wired, re-wired and cut.
//
//   node --test tests/dashboard/

import { test } from "node:test";
import assert from "node:assert/strict";
import { addStep, propsOf, removeStep, setActive, unwire, wire } from "../../apps/dashboard/src/components/edge-topology/model.ts";

const ok = (r: any) => {
  assert.ok("site" in r, r.error);
  return r.site;
};

const start = (): any => ({
  id: "s",
  host: "shop.example.com",
  placeholder: { kind: "soon" },
  routes: {
    nodes: [
      { id: "router", kind: "router", x: 0, y: 0 },
      { id: "a", kind: "upstream", service_id: "svc-a", x: 0, y: 0 },
      { id: "b", kind: "mock", mock_status: 200, x: 0, y: 0 },
    ],
    edges: [{ id: "e1", from: "router", to: "a" }],
  },
});

function added() {
  const r = addStep(start(), "switch") as any;
  const site = ok(r);
  return { site, id: r.nodeId as string };
}
const outs = (s: any, id: string) => s.routes.edges.filter((e: any) => e.from === id);
const node = (s: any, id: string) => s.routes.nodes.find((n: any) => n.id === id);

test("a new switch points where traffic already went", () => {
  const { site, id } = added();
  assert.equal(outs(site, id).length, 1);
  assert.equal(node(site, id).active, outs(site, id)[0].id);
});

test("another exit changes nothing until it is picked", () => {
  const { site, id } = added();
  const was = node(site, id).active;
  const two = ok(wire(site, id, { nodeId: "b" }, "new"));
  assert.equal(outs(two, id).length, 2);
  assert.equal(node(two, id).active, was);
  const other = outs(two, id)[1].id;
  assert.equal(node(setActive(two, id, other), id).active, other);
});

test("dragging from an exit's dot moves that exit, which stays picked", () => {
  const { site, id } = added();
  const was = node(site, id).active;
  const moved = ok(wire(site, id, { nodeId: "b" }, was));
  assert.deepEqual(outs(moved, id).map((e: any) => [e.id, e.to]), [[was, "b"]]);
  assert.equal(node(moved, id).active, was);
});

test("cutting the picked cable, or what it leads to, leaves the switch pointing nowhere", () => {
  const { site, id } = added();
  const two = ok(wire(site, id, { nodeId: "b" }, "new"));
  for (const cut of [unwire(two, node(two, id).active), removeStep(two, "a")]) {
    assert.equal(outs(cut, id).length, 1);
    assert.equal(node(cut, id).active, undefined);
  }
});

test("a loose switch does not keep the name of a cable it left behind", () => {
  const { site, id } = added();
  assert.equal(propsOf(node(site, id)).active, undefined);
});
