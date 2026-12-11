// "Other sites" on the map: the site for hosts no other site answers on. It has no name to get
// a certificate for, so no HTTPS step gets onto it, by the step menu or by a copied route.
//
//   node --test tests/dashboard/

import { test } from "node:test";
import assert from "node:assert/strict";
import { addStep, withoutHTTPS } from "../../apps/dashboard/src/components/edge-topology/model.ts";
import { siteName } from "../../apps/dashboard/src/lib/site-address.ts";

const node = (id: string, kind: string) => ({ id, kind, x: 0, y: 0 });
const routes = (nodes: ReturnType<typeof node>[], edges: [string, string][], entry?: string): any => ({
  nodes: [node("router", "router"), ...nodes],
  edges: edges.map(([from, to], i) => ({ id: `e${i}`, from, to })),
  ...(entry ? { entry } : {}),
});
const cables = (r: any) => r.edges.map((e: any) => `${e.from}>${e.to}`).sort();

test("it is called by what it takes, every other site by its address", () => {
  assert.equal(siteName("*"), "Other sites");
  assert.equal(siteName("*.example.com"), "*.example.com");
});

test("an HTTPS step can't be added to it", () => {
  const rest: any = { id: "other-sites", host: "*", routes: routes([], []) };
  assert.ok("error" in addStep(rest, "https"));
});

test("a copied route loses its HTTPS step and keeps its cable", () => {
  const front = routes([node("https", "https"), node("l", "limit"), node("u", "upstream")], [["https", "l"], ["l", "router"], ["router", "u"]]);
  const got = withoutHTTPS(front);
  assert.deepEqual(cables(got), ["l>router", "router>u"]);
  assert.ok(!got.nodes.some((n) => n.kind === "https"));
  // Between two steps: what led to it leads on to what it led to.
  assert.deepEqual(cables(withoutHTTPS(routes([node("l", "limit"), node("https", "https")], [["l", "https"], ["https", "router"]]))), ["l>router"]);
  // The site's cable went to it: it goes on to the next one.
  assert.equal(withoutHTTPS(routes([node("https", "https"), node("l", "limit")], [["https", "l"]], "https")).entry, "l");
  // The original is left as it was.
  assert.equal(front.nodes.length, 4);
});
