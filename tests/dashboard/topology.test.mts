// The Topology map's own logic, without a browser: what drawing, moving and removing cables
// does to a site's routes, which path lights up, the rewrite warning, and the body rewrite
// preview (which must give what the edge gives).
//
//   node --test tests/dashboard/          (Node 22.18+ reads TypeScript as is)

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  addPort,
  addRule,
  addStep,
  cutFront,
  findStep,
  FRONT_CABLE,
  frontCable,
  frontOf,
  guardsAsSteps,
  httpsOn,
  moveRule,
  offWays,
  offWord,
  passWay,
  putInside,
  removeRule,
  setStepState,
  takeOut,
  focusPath,
  layout,
  pathsReaching,
  previewBodyRules,
  removeStep,
  rewriteMiss,
  rewritePath,
  reroute,
  stepLabel,
  swapBranches,
  twoWay,
  wire,
  unwire,
} from "../../apps/dashboard/src/components/edge-topology/model.ts";

type N = { id: string; kind: string; [k: string]: unknown };
type E = { id: string; from: string; to: string; branch?: string; weight?: number };

/** A site with these steps and cables (the router is added). */
function site(nodes: N[], edges: E[]): any {
  return {
    id: "s",
    host: "shop.example.com",
    routes: { nodes: [{ id: "router", kind: "router", x: 0, y: 0 }, ...nodes.map((n) => ({ x: 0, y: 0, ...n }))], edges },
    placeholder: { kind: "soon" },
  };
}
const up = (id: string, svc: string): N => ({ id, kind: "upstream", service_id: svc });
const ok = (r: { site: any } | { error: string }) => {
  assert.ok("site" in r, "error" in r ? r.error : "");
  return (r as { site: any }).site;
};
const cables = (s: any) => s.routes.edges.map((e: E) => `${e.from}>${e.to}${e.branch ? `:${e.branch}` : ""}`).sort();
const hasNode = (s: any, id: string) => s.routes.nodes.some((n: N) => n.id === id);

/* ---------------- wiring never takes steps away, never joins two routes ---------------- */

test("a new cable from a step that already sends somewhere takes the old one's place", () => {
  // router → cache → svc-a; a loose headers step h is cabled from cache: the old cable is cut.
  const s = site([{ id: "cache", kind: "cache", cache_ttl_s: 60 }, up("a", "svc-a"), { id: "h", kind: "headers" }], [
    { id: "e1", from: "router", to: "cache" },
    { id: "e2", from: "cache", to: "a" },
  ]);
  const out = ok(wire(s, "cache", { nodeId: "h" }));
  assert.deepEqual(cables(out), ["cache>h", "router>cache"].sort());
  assert.ok(hasNode(out, "h"));
});

test("a shadow copy cabled in mid-route: what it copied to becomes its copy cable", () => {
  const s = site([{ id: "cache", kind: "cache", cache_ttl_s: 60 }, up("a", "svc-a"), { id: "cp", kind: "mirror", sample_rate_pct: 100 }, { id: "t", kind: "tunnel", tunnel_id: "tun_dev" }], [
    { id: "e1", from: "router", to: "cache" },
    { id: "e2", from: "cache", to: "a" },
    { id: "e3", from: "cp", to: "t" },
  ]);
  const out = ok(wire(s, "cache", { nodeId: "cp" }));
  assert.deepEqual(cables(out), ["cache>cp", "cp>t:copy", "router>cache"].sort());
  assert.ok(twoWay(out, out.routes.nodes.find((n: N) => n.id === "cp")));
});

test("an address or a tunnel a cable no longer reaches stays on the map", () => {
  const s = site([{ id: "cache", kind: "cache" }, { id: "x", kind: "upstream", address: "http://10.0.0.9:8080" }, { id: "t", kind: "tunnel", tunnel_id: "tun_dev" }], [
    { id: "e1", from: "router", to: "cache" },
    { id: "e2", from: "cache", to: "x" },
  ]);
  const out = ok(wire(s, "cache", { nodeId: "t" }));
  assert.ok(hasNode(out, "x"), "the address stays, not connected");
  assert.ok(hasNode(unwire(out, out.routes.edges.find((e: E) => e.to === "t").id), "t"), "so does the tunnel");
});

test("cabling a one-way step to a step that has its own way on moves the cable, and keeps the old chain on the map", () => {
  // router → cache → rewrite → a ; router-less: limit → b. Cable cache → limit.
  const s = site([{ id: "cache", kind: "cache" }, { id: "rw", kind: "rewrite", strip_prefix: "/x" }, up("a", "svc-a"), { id: "lim", kind: "limit", limit_rps: 5 }, up("b", "svc-b")], [
    { id: "e1", from: "router", to: "cache" },
    { id: "e2", from: "cache", to: "rw" },
    { id: "e3", from: "rw", to: "a" },
    { id: "e4", from: "lim", to: "b" },
  ]);
  const out = ok(wire(s, "cache", { nodeId: "lim" }));
  assert.ok(cables(out).includes("cache>lim"));
  assert.ok(hasNode(out, "rw") && hasNode(out, "a"), "the old chain (rewrite → a) stays");
  assert.ok(cables(out).includes("rw>a"));
});

test("a second cable from a copy mid-route is its copy; from a match mid-route, its 'otherwise'", () => {
  const s = site([{ id: "h", kind: "headers" }, { id: "cp", kind: "mirror" }, { id: "m", kind: "match", header: "X", value: "1" }, up("a", "svc-a"), up("c", "svc-c")], [
    { id: "e1", from: "router", to: "h" },
    { id: "e2", from: "h", to: "cp" },
    { id: "e3", from: "cp", to: "m" },
    { id: "e4", from: "m", to: "a" },
  ]);
  const withCopy = ok(wire(s, "cp", { target: { key: "svc:svc-c", kind: "service", serviceId: "svc-c", label: "c", sub: "", health: "healthy", tags: [] } as any }));
  assert.ok(cables(withCopy).some((c: string) => c.endsWith(":copy")), "the copy cable");
  const withElse = ok(wire(withCopy, "m", { target: { key: "svc:svc-c", kind: "service", serviceId: "svc-c", label: "c", sub: "", health: "healthy", tags: [] } as any }));
  assert.ok(cables(withElse).some((c: string) => c.startsWith("m>") && c.endsWith(":else")), "the else cable");
  // From a dot that has its cable: the new one replaces it, the other stays.
  const svcD = { key: "svc:svc-d", kind: "service", serviceId: "svc-d", label: "d", sub: "", health: "healthy", tags: [] } as any;
  const moved = ok(wire(withElse, "m", { target: svcD }, "yes"));
  const fromM = cables(moved).filter((c: string) => c.startsWith("m>"));
  assert.equal(fromM.length, 2);
  assert.ok(fromM.some((c: string) => c.endsWith(":else")) && fromM.some((c: string) => !c.includes(":")));
  assert.ok(!cables(moved).includes("m>a"), "the yes cable now goes to d");
});

test("a copy's copy can't go to a step", () => {
  const s = site([{ id: "h", kind: "headers" }, { id: "cp", kind: "mirror" }, up("a", "svc-a"), { id: "h2", kind: "headers" }], [
    { id: "e1", from: "router", to: "h" },
    { id: "e2", from: "h", to: "cp" },
    { id: "e3", from: "cp", to: "a" },
    { id: "e9", from: "h2", to: "a" },
  ]);
  assert.match(String((wire(s, "cp", { nodeId: "h2" }) as any).error), /service, an address or a local tunnel/);
});

test("dropping a cable's end on a step moves it there, nothing more", () => {
  const s = site([{ id: "cache", kind: "cache" }, up("a", "svc-a"), { id: "lim", kind: "limit", limit_rps: 5 }], [
    { id: "e1", from: "router", to: "cache" },
    { id: "e2", from: "cache", to: "a" },
  ]);
  const out = ok(reroute(s, "e2", { nodeId: "lim" }));
  assert.deepEqual(cables(out), ["cache>lim", "router>cache"].sort());
});

test("removing a step takes only that step: what was before and after it stays", () => {
  const s = site([{ id: "split", kind: "splitter" }, { id: "h", kind: "headers" }, { id: "rw", kind: "rewrite", strip_prefix: "/x" }, up("a", "svc-a"), up("b", "svc-b")], [
    { id: "e1", from: "router", to: "split" },
    { id: "e2", from: "split", to: "h", weight: 50 },
    { id: "e3", from: "split", to: "b", weight: 50 },
    { id: "e4", from: "h", to: "rw" },
    { id: "e5", from: "rw", to: "a" },
  ]);
  const out = removeStep(s, "split");
  assert.ok(hasNode(out, "h") && hasNode(out, "rw") && !hasNode(out, "split"));
  assert.deepEqual(cables(out), ["h>rw", "rw>a"].sort());
});

test("removing a cable keeps the steps after it", () => {
  const s = site([{ id: "split", kind: "splitter" }, up("a", "svc-a"), up("b", "svc-b")], [
    { id: "e1", from: "router", to: "split" },
    { id: "e2", from: "split", to: "a", weight: 50 },
    { id: "e3", from: "split", to: "b", weight: 50 },
  ]);
  const out = unwire(s, "e1");
  assert.ok(hasNode(out, "split") && hasNode(out, "a") && hasNode(out, "b"));
});

test("removing a copy or a match mid-route takes its cables and joins nothing in its place", () => {
  const s = site([{ id: "h", kind: "headers" }, { id: "cp", kind: "mirror" }, up("a", "svc-a"), { id: "t", kind: "tunnel", tunnel_id: "tun_dev" }], [
    { id: "e1", from: "router", to: "h" },
    { id: "e2", from: "h", to: "cp" },
    { id: "e3", from: "cp", to: "a" },
    { id: "e4", from: "cp", to: "t", branch: "copy" },
  ]);
  assert.deepEqual(cables(removeStep(s, "cp")), ["router>h"], "h is not joined to the service the copy led on to");
  const m = site([{ id: "h", kind: "headers" }, { id: "m", kind: "match", header: "X", value: "1" }, up("a", "svc-a"), up("b", "svc-b")], [
    { id: "e1", from: "router", to: "h" },
    { id: "e2", from: "h", to: "m" },
    { id: "e3", from: "m", to: "b" },
    { id: "e4", from: "m", to: "a", branch: "else" },
  ]);
  assert.deepEqual(cables(removeStep(m, "m")), ["router>h"], "h is not joined to the else cable's service");
});

test("swapping a match's two cables", () => {
  const m = site([{ id: "h", kind: "headers" }, { id: "m", kind: "match", header: "X", value: "1" }, up("a", "svc-a"), up("b", "svc-b")], [
    { id: "e1", from: "router", to: "h" },
    { id: "e2", from: "h", to: "m" },
    { id: "e3", from: "m", to: "b" },
    { id: "e4", from: "m", to: "a", branch: "else" },
  ]);
  assert.deepEqual(cables(ok(swapBranches(m, "m"))), ["h>m", "m>a", "m>b:else", "router>h"].sort());
});

test("the map warns about a copy or a match mid-route that misses a cable", () => {
  const s = site([{ id: "h", kind: "headers" }, { id: "cp", kind: "mirror" }, up("a", "svc-a")], [
    { id: "e1", from: "router", to: "h" },
    { id: "e2", from: "h", to: "cp" },
    { id: "e3", from: "cp", to: "a" },
  ]);
  const { nodes } = layout({ sites: [s], services: [] } as any, { expanded: new Set(["s"]), visibleSites: new Set(["s"]), visibleTargets: new Set(), focus: null, positions: {} });
  assert.equal(nodes.find((n: any) => n.id === "in:s:cp")?.data.warn, "add the copy cable");
});

/* ---------------- a condition: rules, each with its own cable ---------------- */

const condSite = () =>
  site(
    [
      { id: "cond", kind: "condition", rules: [{ id: "r1", match: [], steps: [] }] },
      { id: "p", kind: "match", match_on: "path", value: "/api" },
      { id: "lim", kind: "limit", limit_rps: 5 },
      { id: "sp", kind: "splitter" },
      up("a", "svc-a"),
      up("b", "svc-b"),
    ],
    [{ id: "e1", from: "router", to: "cond" }],
  );

test("steps dragged into a rule land where their kind belongs: a match is what it checks, a one-way step what it does", () => {
  let s = ok(putInside(condSite(), "cond", "r1", "p"));
  s = ok(putInside(s, "cond", "r1", "lim"));
  const r = findStep(s, "cond")!.node.rules![0];
  assert.deepEqual(r.match.map((m: N) => m.id), ["p"]);
  assert.deepEqual(r.steps.map((x: N) => x.id), ["lim"]);
  assert.ok(!s.routes.nodes.some((n: N) => n.id === "p" || n.id === "lim"), "they left the routes");
  assert.equal(findStep(s, "lim")?.rule?.id, "r1");
  assert.match(String((putInside(s, "cond", "r1", "sp") as any).error), /can't go in a rule/);
  // Out again, onto the map, not connected.
  const out = ok(takeOut(s, "lim"));
  assert.ok(out.routes.nodes.some((n: N) => n.id === "lim"));
});

test("each rule has its own cable, and one more for the rest; a new cable from a rule's dot replaces its old one", () => {
  let s = addRule(condSite(), "cond");
  assert.deepEqual(findStep(s, "cond")!.node.rules!.map((r: any) => r.id), ["r1", "r2"]);
  s = ok(wire(s, "cond", { nodeId: "a" }, "r1"));
  s = ok(wire(s, "cond", { nodeId: "b" }, "r2"));
  s = ok(wire(s, "cond", { nodeId: "a" }, "else"));
  assert.deepEqual(cables(s), ["cond>a:else", "cond>a:r1", "cond>b:r2", "router>cond"].sort());
  s = ok(wire(s, "cond", { nodeId: "b" }, "r1"));
  assert.ok(cables(s).includes("cond>b:r1") && !cables(s).includes("cond>a:r1"));
  // A rule taken out takes its cable with it; what it led to stays.
  s = removeRule(s, "cond", "r2");
  assert.deepEqual(cables(s), ["cond>a:else", "cond>b:r1", "router>cond"].sort());
  // Rules are tried in order: move one up.
  s = moveRule(addRule(s, "cond"), "cond", "r2", 0);
  assert.deepEqual(findStep(s, "cond")!.node.rules!.map((r: any) => r.id), ["r2", "r1"]);
});

/* ---------------- switching steps off ---------------- */

test("how each kind of step can be off, and where traffic goes then", () => {
  const s = site(
    [
      { id: "cp", kind: "mirror" },
      { id: "sp", kind: "splitter", state: "pass", pass_to: "e4" },
      { id: "mt", kind: "maintenance" },
      up("a", "svc-a"),
      up("b", "svc-b"),
      { id: "t", kind: "tunnel", tunnel_id: "tun_dev" },
    ],
    [
      { id: "e1", from: "router", to: "cp" },
      { id: "e2", from: "cp", to: "t" },
      { id: "e5", from: "router", to: "sp" },
      { id: "e3", from: "sp", to: "a", weight: 80 },
      { id: "e4", from: "sp", to: "b", weight: 20 },
    ],
  );
  const node = (id: string) => s.routes.nodes.find((n: N) => n.id === id);
  assert.deepEqual(offWays(s, node("cp")), ["pass"], "a copy off the router: only off (no copies)");
  assert.deepEqual(offWays(s, node("mt")), ["pass"], "maintenance: only off (no page)");
  assert.deepEqual(offWays(s, node("a")), ["block"], "an end: only off (gets nothing)");
  assert.deepEqual(offWays(s, node("sp")), ["pass", "block"]);
  assert.equal(passWay(s, node("sp"))?.id, "e4", "a split off: everything down the cable picked");
  assert.equal(passWay(s, node("cp")), undefined, "a copy off the router: nothing goes on");
  assert.match(offWord(s, node("sp")), /all to svc-b/);
  const off = setStepState(s, "cp", "pass");
  assert.equal(off.routes.nodes.find((n: N) => n.id === "cp").state, "pass");
  assert.equal(setStepState(off, "cp", "").routes.nodes.find((n: N) => n.id === "cp").state, undefined);
});

/* ---------------- a group block's ports ---------------- */

test("a cable through a group block's port: the port is a step that passes requests on", () => {
  const s = site([up("a", "svc-a"), { id: "h", kind: "headers" }], [{ id: "e1", from: "router", to: "a" }]);
  const p = addPort(s);
  // From the site into the block's way in: the everyday route now goes into the block…
  let out = ok(wire(p.site, "router", { nodeId: p.nodeId }));
  assert.ok(cables(out).includes(`router>${p.nodeId}`) && !cables(out).includes("router>a"));
  assert.deepEqual(frontOf(out), [], "a port is not put in front of every route");
  // …and from the way in, on to a step inside.
  out = ok(wire(out, p.nodeId, { nodeId: "h" }));
  assert.ok(cables(out).includes(`${p.nodeId}>h`));
  // Taking the port away takes its cables, and joins nothing up in its place.
  const gone = cables(removeStep(out, p.nodeId));
  assert.ok(!gone.includes("router>h"), "the site is not joined to the step inside by itself");
  assert.deepEqual(gone, []);
});

/* ---------------- in front of every route ---------------- */

test("site-wide checks go in front of the router, in a line, and every request passes them", () => {
  const s = site([up("a", "svc-a")], [{ id: "e1", from: "router", to: "a" }]);
  const one = addStep(s, "limit") as any;
  const two = addStep(one.site, "firewall") as any;
  assert.deepEqual(frontOf(two.site), [one.nodeId, two.nodeId]);
  // The old pipeline, moved: the same order a request met it in.
  const old = { ...s, pipeline: { waf: { enabled: true, mode: "prevention", ruleset: "owasp-crs-v4", paranoia: 1, anomaly_threshold: 5, exclusions: [] }, rate_limit: { enabled: true, rps: 10, burst: 20, key: "ip", status: 429 }, geo_ip: { allow_ips: [] } } };
  const moved = guardsAsSteps(old as any);
  assert.deepEqual(frontOf(moved), ["guard-limit", "guard-firewall"]);
  assert.equal(moved.pipeline.waf.enabled, false);
  assert.deepEqual(frontOf(guardsAsSteps(moved)), ["guard-limit", "guard-firewall"], "twice changes nothing");
});

test("HTTPS is a step: first in line, one per site, and without it the site is plain HTTP", () => {
  const tls = { force_https: true, hsts: true, min_version: "1.2", http3: true };
  const s = { ...site([up("a", "svc-a")], [{ id: "e1", from: "router", to: "a" }]), access: "direct", cert: { mode: "auto" } };
  // A site that had HTTPS before it was a step gets one, ahead of its other steps.
  const moved = guardsAsSteps({ ...s, pipeline: { tls, rate_limit: { enabled: true, rps: 10, burst: 20, key: "ip", status: 429 }, geo_ip: { allow_ips: [] } } });
  assert.deepEqual(frontOf(moved), ["https", "guard-limit"]);
  assert.ok(httpsOn(moved));
  // Taken off, it stays off.
  const without = removeStep(moved, "https");
  assert.ok(!httpsOn(guardsAsSteps(without)), "the step is not put back");
  assert.ok(!without.routes.nodes.some((n: N) => n.kind === "https"));
  // Like any first step, removing it took the site's cable with it; draw that cable again.
  assert.ok(without.routes.unplugged);
  delete without.routes.unplugged;
  // Added again it goes first; a second one is refused.
  const again = addStep(without, "https") as any;
  assert.equal(frontOf(again.site)[0], again.nodeId);
  assert.ok(httpsOn(again.site));
  assert.ok("error" in addStep(again.site, "https"));
  // Switched off counts as not there.
  assert.deepEqual(offWays(again.site, findStep(again.site, again.nodeId)!.node), ["pass"]);
  assert.ok(!httpsOn(setStepState(again.site, again.nodeId, "pass")));
  // A tunnel site has no certificate here, so it gets no step.
  const tunnel = guardsAsSteps({ ...s, access: "tunnel", cert: { mode: "none" }, pipeline: { tls } });
  assert.ok(!tunnel.routes.nodes.some((n: N) => n.kind === "https"));
});

test("a step the site's cable does not reach gives no HTTPS and lights no cable into the site", () => {
  // The site's cable goes to "clean"; the HTTPS step only has a hidden cable on to the router.
  const s = site([{ id: "https", kind: "https" }, { id: "clean", kind: "clean" }, up("a", "svc-a")], [
    { id: "e1", from: "https", to: "router" },
    { id: "e2", from: "clean", to: "a" },
  ]);
  s.routes.entry = "clean";
  s.pipeline = { tls: { as_step: true } };
  assert.ok(!httpsOn(s));
  const lit = focusPath([s], "in:s:https")!;
  assert.ok(!lit.canvas.has("site:s") && !lit.canvas.has("visitors"), "nothing leads to it, so the site stays unlit");
  const on = focusPath([s], "in:s:clean")!;
  assert.ok(on.canvas.has("in:s:clean"));
});

test("cutting the cable from the site to its first step in front cuts that cable only", () => {
  const s = site([up("a", "svc-a")], [{ id: "e1", from: "router", to: "a" }]);
  const one = addStep(s, "limit") as any;
  const two = addStep(one.site, "firewall") as any;
  const out = cutFront(two.site);
  assert.equal(out.routes.unplugged, true);
  assert.deepEqual(cables(out), cables(two.site), "every other cable stays");
  assert.deepEqual(frontOf(out), [one.nodeId, two.nodeId], "no step moves up to take its place");
  assert.equal(frontCable(out), undefined, "the cable is gone from the map");
  // A cable from the site to that step puts it back.
  const back = ok(wire(out, "router", { nodeId: one.nodeId }));
  assert.ok(!back.routes.unplugged);
  assert.deepEqual(cables(back), cables(two.site));
  // Its far end dragged onto another step, like any cable: only where it goes changes.
  const moved = ok(reroute(back, FRONT_CABLE, { nodeId: two.nodeId }));
  assert.equal(moved.routes.entry, two.nodeId);
  assert.deepEqual(cables(moved), cables(two.site));
  assert.equal(frontCable(moved)?.to, two.nodeId);
  // and back onto the first step: as it was.
  assert.equal(ok(reroute(moved, FRONT_CABLE, { nodeId: one.nodeId })).routes.entry, undefined);
});

test("a cable from the last step in front goes from that step, not from the site", () => {
  const s = site([up("a", "svc-a"), { id: "h", kind: "headers" } as any], [{ id: "e1", from: "router", to: "a" }]);
  const one = addStep(s, "clean") as any;
  const two = addStep(one.site, "firewall") as any;
  const out = ok(wire(two.site, two.nodeId, { nodeId: "h" }));
  assert.ok(cables(out).includes(`${two.nodeId}>h`), "the cable leaves the firewall");
  assert.ok(!cables(out).some((c) => c.startsWith("router>")), "the site gets no new cable");
  assert.equal(frontCable(out)?.to, one.nodeId, "the site's cable stays on the first step");
  assert.ok(cables(out).includes(`${one.nodeId}>${two.nodeId}`));
});

test("a cable into a step in front of the site is a cable like any other", () => {
  const s = site([up("a", "svc-a"), { id: "c", kind: "clean" } as any], [{ id: "e1", from: "router", to: "a" }]);
  const one = addStep(s, "firewall") as any;
  const out = ok(wire(one.site, "c", { nodeId: one.nodeId }));
  assert.ok(cables(out).includes(`c>${one.nodeId}`));
});

/* ---------------- what lights up ---------------- */

const userSite = site(
  [
    { id: "m", kind: "match", match_on: "path", value: "/home" },
    { id: "br", kind: "body_rewrite", body_rules: [{ find: "a", replace: "b" }] },
    { id: "rw", kind: "rewrite", strip_prefix: "/home" },
    up("home", "ycr17"),
    up("def", "default"),
    { id: "copy", kind: "mirror", sample_rate_pct: 100 },
    { id: "tun", kind: "tunnel", tunnel_id: "tun_dev" },
  ],
  [
    { id: "e1", from: "router", to: "m" },
    { id: "e2", from: "m", to: "br" },
    { id: "e3", from: "br", to: "rw" },
    { id: "e4", from: "rw", to: "home" },
    { id: "e5", from: "router", to: "def" },
    { id: "e6", from: "router", to: "copy" },
    { id: "e7", from: "copy", to: "tun" },
  ],
);
const lit = (f: string) => [...(focusPath([userSite], f)?.edges ?? [])].sort();

test("a picked step, cable or destination lights only its path", () => {
  assert.deepEqual(lit("in:s:br"), ["s:e1", "s:e2", "s:e3", "s:e4"]);
  assert.deepEqual(lit("x:s:e4"), ["s:e1", "s:e2", "s:e3", "s:e4"]);
  assert.deepEqual(lit("x:s:e5"), ["s:e5"]);
  assert.deepEqual(lit("t:svc:ycr17"), ["s:e1", "s:e2", "s:e3", "s:e4"]);
  assert.deepEqual(lit("in:s:copy"), ["s:e6", "s:e7"]);
  assert.equal(focusPath([userSite], "site:s"), null);
});

/* ---------------- the rewrite warning ---------------- */

test("a path rewrite behind a match that never lets its prefix through is flagged", () => {
  const s = site([{ id: "m", kind: "match", match_on: "path", value: "/home" }, { id: "rw", kind: "rewrite", strip_prefix: "/assets", add_prefix: "/home/assets" }, up("a", "svc-a")], [
    { id: "e1", from: "router", to: "m" },
    { id: "e2", from: "m", to: "rw" },
    { id: "e3", from: "rw", to: "a" },
  ]);
  assert.deepEqual(pathsReaching(s, "rw"), ["/home"]);
  assert.deepEqual(rewriteMiss(s, s.routes.nodes.find((n: N) => n.id === "rw")), { strip: "/assets", paths: ["/home"] });
  const fixed = site([{ id: "m", kind: "match", match_on: "path", value: "/home, /assets" }, { id: "rw", kind: "rewrite", strip_prefix: "/home" }, up("a", "svc-a")], [
    { id: "e1", from: "router", to: "m" },
    { id: "e2", from: "m", to: "rw" },
    { id: "e3", from: "rw", to: "a" },
  ]);
  assert.equal(rewriteMiss(fixed, fixed.routes.nodes.find((n: N) => n.id === "rw")), null);
});

test("the dashboard rewrites a path exactly as the edge does", () => {
  for (const [p, want] of [
    ["/api", "/v1/"],
    ["/apis", "/v1/apis"],
    ["/other", "/v1/other"],
    ["/api/users", "/v1/users"],
  ] as const)
    assert.equal(rewritePath(p, "/api", "/v1"), want);
});

/* ---------------- the body rewrite preview ---------------- */

test("the body rewrite preview gives what the edge gives", () => {
  const html = `<link href="/assets/app.css"><script src="/assets/app.js"></script><a href="http://internal:8080/x">x</a>`;
  const rules = [
    { find: `"/assets/`, replace: `"/home/assets/` },
    { find: `http://internal(:\\d+)?`, replace: `https://public.example`, regex: true, ignore_case: true },
    { find: `user-(\\d+)`, replace: `u\${1}`, regex: true },
  ];
  const p = previewBodyRules(html, rules);
  assert.equal(p.out, `<link href="/home/assets/app.css"><script src="/home/assets/app.js"></script><a href="https://public.example/x">x</a>`);
  assert.equal(p.count, 3);
  assert.equal(previewBodyRules("a", [{ find: "a", replace: "b" }, { find: "b", replace: "c" }]).out, "c");
  assert.equal(previewBodyRules("a", [{ find: "a", replace: "$1 x" }]).out, "$1 x");
  assert.equal(previewBodyRules("v=2", [{ find: "v=(?P<n>\\d)", replace: "version ${n}", regex: true }]).out, "version 2");
  assert.equal(previewBodyRules("a.b a+b", [{ find: "a.b", replace: "X" }]).out, "X a+b");
  assert.match(previewBodyRules("xy", [{ find: "(?<=x)y", replace: "", regex: true }]).errors[0] ?? "", /RE2/);
  assert.equal(stepLabel({ id: "x", kind: "body_rewrite", body_rules: rules, x: 0, y: 0 } as any), "Rewrite body · 3 rules");
});
