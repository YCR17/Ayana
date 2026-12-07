// Where the Topology map puts things when it arranges them itself (and what "Tidy up" goes back
// to): steps of one route in a straight row, columns that leave room for a cable, each
// destination right of the last step that sends to it (not all lined up at the far edge), and
// nothing on top of anything else.
//
//   node --test tests/dashboard/          (Node 22.18+ reads TypeScript as is)

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  addStep,
  analyse,
  BAN_PATHS,
  cabledTargets,
  deadCables,
  filterMap,
  firewallOf,
  frontCable,
  handleOf,
  layout,
  matchLabel,
  oneWay,
  passWay,
  pathHits,
  removeStep,
  reroute,
  routeSteps,
  SECURE_HEADERS,
  stepChoices,
  stepLabel,
  swapBranches,
  twoWay,
  unwire,
  wire,
} from "../../apps/dashboard/src/components/edge-topology/model.ts";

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

/* ---------------- the ban step and its caught cable, and the newer steps ---------------- */

const withBan = () => {
  const site: any = viaService("a", "svc_web");
  const res: any = addStep(site, "ban");
  assert.ok(!res.error, res.error);
  const d = res.site;
  d.routes.nodes.push({ id: "trap", kind: "upstream", service_id: "svc_trap", x: 0, y: 0 });
  return { d, ban: res.nodeId as string };
};

test("a ban goes in front of the route with its plain cable, and has two ways out", () => {
  const { d, ban } = withBan();
  const node = d.routes.nodes.find((n: any) => n.id === ban);
  assert.equal(node.kind, "ban");
  assert.ok(twoWay(d, node), "a ban has two cables, wherever it stands");
  assert.equal(oneWay("ban"), false, "a ban can't stand in front of the router: the engine refuses it");
  for (const k of ["cors", "body_limit", "compress"]) assert.ok(oneWay(k), `${k} is one-way`);
  assert.deepEqual(
    d.routes.edges.filter((e: any) => e.from === ban).map((e: any) => e.branch),
    [undefined],
    "the plain cable only, until a caught one is drawn",
  );
});

test("a cable drawn from the caught dot is the caught cable, and the plain one stays", () => {
  const { d, ban } = withBan();
  const res: any = wire(d, ban, { nodeId: "trap" }, "caught");
  assert.ok(!res.error, res.error);
  const outs = res.site.routes.edges.filter((e: any) => e.from === ban);
  assert.deepEqual(outs.map((e: any) => e.branch).sort(), [undefined, "caught"].sort());
  assert.equal(handleOf(res.site.routes.nodes.find((n: any) => n.id === ban), outs.find((e: any) => e.branch === "caught")), "caught");

  // A second one from the same dot takes the first one's place.
  res.site.routes.nodes.push({ id: "trap2", kind: "upstream", service_id: "svc_trap2", x: 0, y: 0 });
  const again: any = wire(res.site, ban, { nodeId: "trap2" }, "caught");
  const caught = again.site.routes.edges.filter((e: any) => e.from === ban && e.branch === "caught");
  assert.equal(caught.length, 1);
  assert.equal(caught[0].to, "trap2");
});

test("where the caught cable goes shows on the map as a destination nobody reaches by chance", () => {
  const { d, ban } = withBan();
  const res: any = wire(d, ban, { nodeId: "trap" }, "caught");
  const { links } = analyse({ sites: [res.site], services: [service("svc_web", []), service("svc_trap", [])] } as any);
  const trap = links.find((l: any) => l.target === "svc:svc_trap");
  const app = links.find((l: any) => l.target === "svc:svc_web");
  assert.ok(trap && app, "both destinations are drawn");
  assert.equal(trap.share, 0, "no share of the traffic is assumed to be caught");
  assert.equal(app.share, 1, "everyone else goes on");
  assert.match(trap.match ?? "", /caught/);
});

test("taking a ban out takes only it and its cables, and joins nothing up in its place", () => {
  const { d, ban } = withBan();
  const wired: any = wire(d, ban, { nodeId: "trap" }, "caught");
  const out = removeStep(wired.site, ban);
  assert.equal(out.routes.nodes.some((n: any) => n.id === ban), false);
  assert.equal(out.routes.edges.some((e: any) => e.from === ban || e.to === ban), false);
  // Nothing was connected by itself: the router's cable to the route and the way on are gone with it.
  assert.equal(out.routes.edges.length, 0, "no other cable appeared");
  assert.equal(linkTo(out, "svc:svc_web"), undefined, "the service is not connected any more");
});

test("removing a step in the middle of a route leaves the steps around it unconnected", () => {
  const site: any = {
    id: "s",
    host: "s.example.com",
    placeholder: { kind: "soon" },
    routes: {
      nodes: [
        { id: "router", kind: "router", x: 0, y: 0 },
        { id: "h1", kind: "headers", x: 0, y: 0 },
        { id: "h2", kind: "headers", x: 0, y: 0 },
        { id: "h3", kind: "headers", x: 0, y: 0 },
        { id: "ea", kind: "upstream", service_id: "svc_a", x: 0, y: 0 },
      ],
      edges: [
        { id: "e0", from: "router", to: "h1" },
        { id: "e1", from: "h1", to: "h2" },
        { id: "e2", from: "h2", to: "h3" },
        { id: "e3", from: "h3", to: "ea" },
      ],
    },
  };
  const out = removeStep(site, "h2");
  assert.deepEqual(out.routes.edges.map((e: any) => e.id).sort(), ["e0", "e3"], "only the two cables of h2 went");
  assert.equal(out.routes.edges.some((e: any) => e.from === "h1" && e.to === "h3"), false, "h1 was not joined to h3");
});

test("removing the first step in front leaves the site cut off, and the next step does not take its cable", () => {
  const site = frontSite();
  const out = removeStep(site, "clean");
  assert.equal(frontCable(out), undefined, "the site's cable went with the step");
  assert.ok(out.routes.unplugged);
  assert.equal(out.routes.edges.some((e: any) => e.to === "fw"), false, "the firewall is not connected to the site");
});

test("swapping a ban's cables turns the plain one into the caught one", () => {
  const { d, ban } = withBan();
  const wired: any = wire(d, ban, { nodeId: "trap" }, "caught");
  const before = wired.site.routes.edges.filter((e: any) => e.from === ban).map((e: any) => `${e.to}:${e.branch ?? ""}`).sort();
  const swapped: any = swapBranches(wired.site, ban);
  const after = swapped.site.routes.edges.filter((e: any) => e.from === ban).map((e: any) => `${e.to}:${e.branch ?? ""}`).sort();
  assert.notDeepEqual(before, after);
  assert.ok(after.includes("trap:") && after.some((x: string) => x.endsWith(":caught")));
});

test("secure headers is a headers step with the usual protective headers filled in", () => {
  const { kind, props } = stepChoices.secure_headers;
  assert.equal(kind, "headers");
  assert.equal(props.set_response_headers, SECURE_HEADERS);
  assert.equal(SECURE_HEADERS["X-Content-Type-Options"], "nosniff");
  assert.ok(props.remove_response_headers?.includes("X-Powered-By"));
  const res: any = addStep(viaService("a", "svc_web"), "secure_headers");
  assert.ok(!res.error);
  const n = res.site.routes.nodes.find((x: any) => x.id === res.nodeId);
  assert.equal(n.kind, "headers");
  assert.equal(stepLabel(n), `Headers · ${Object.keys(SECURE_HEADERS).length + 2}`);
});

test("the labels of the newer steps", () => {
  assert.equal(stepLabel({ id: "x", kind: "ban", ban_minutes: 60, x: 0, y: 0 } as any), "Ban · 60 min");
  assert.equal(stepLabel({ id: "x", kind: "cors", cors_origins: ["https://a.dev"], x: 0, y: 0 } as any), "CORS · 1 origin");
  assert.equal(stepLabel({ id: "x", kind: "body_limit", max_body_kb: 2048, x: 0, y: 0 } as any), "Body ≤ 2 MB");
  assert.equal(stepLabel({ id: "x", kind: "compress", x: 0, y: 0 } as any), "Compress");
});

/* ---------------- a step switched off keeps its cables ---------------- */

const svcs = ["svc_web", "svc_trap", "svc_a", "svc_b"].map((id) => service(id, []));
const linkTo = (site: any, key: string) => analyse({ sites: [site], services: svcs } as any).links.find((l: any) => l.target === key);

test("a ban switched off still has its caught cable, drawn as off, and the way on carries everyone", () => {
  const { d, ban } = withBan();
  const wired: any = wire(d, ban, { nodeId: "trap" }, "caught");
  for (const state of ["pass", "block"]) {
    const site = JSON.parse(JSON.stringify(wired.site));
    site.routes.nodes.find((n: any) => n.id === ban).state = state;
    const trap = linkTo(site, "svc:svc_trap");
    assert.ok(trap, `${state}: the destination behind the caught cable is still connected`);
    assert.equal(trap.share, 0);
    assert.equal(trap.off, true, `${state}: it is marked off`);
    assert.equal(linkTo(site, "svc:svc_web")?.share, state === "pass" ? 1 : 0, `${state}: the way on`);
    const dead = deadCables(site);
    const caught = site.routes.edges.find((e: any) => e.from === ban && e.branch === "caught");
    assert.ok(dead.edges.has(caught.id), `${state}: the caught cable is disabled`);
    const plain = site.routes.edges.find((e: any) => e.from === ban && !e.branch);
    assert.equal(dead.edges.has(plain.id), state === "block", `${state}: the way on is disabled only when everything is stopped`);
  }
  // Switched on, nothing is disabled.
  assert.equal(deadCables(wired.site).edges.size, 0);
});

test("the pass-by cable of a ban is the plain one, whatever order the cables were drawn in", () => {
  const { d, ban } = withBan();
  const wired: any = wire(d, ban, { nodeId: "trap" }, "caught");
  wired.site.routes.edges.reverse(); // the caught cable first
  const node = wired.site.routes.nodes.find((n: any) => n.id === ban);
  assert.equal(passWay(wired.site, node)?.branch, undefined);
});

test("what a switched-off step leaves unused stays connected: match, split, copy", () => {
  const nodes = (extra: any[]) => [{ id: "router", kind: "router", x: 0, y: 0 }, ...extra, { id: "ea", kind: "upstream", service_id: "svc_a", x: 0, y: 0 }, { id: "eb", kind: "upstream", service_id: "svc_b", x: 0, y: 0 }];
  const site = (extra: any[], edges: any[]): any => ({ id: "s", host: "s.example.com", routes: { nodes: nodes(extra), edges }, placeholder: { kind: "soon" } });

  // A match further along: a switched-off match sends everyone down else; the matched branch's service stays.
  const m = site(
    [{ id: "h", kind: "headers", x: 0, y: 0 }, { id: "m", kind: "match", header: "X-A", value: "1", state: "pass", x: 0, y: 0 }],
    [
      { id: "e0", from: "router", to: "h" },
      { id: "e1", from: "h", to: "m" },
      { id: "e2", from: "m", to: "ea" },
      { id: "e3", from: "m", to: "eb", branch: "else" },
    ],
  );
  assert.ok(linkTo(m, "svc:svc_a")?.off, "the matched branch is still there, off");
  assert.equal(linkTo(m, "svc:svc_b")?.share, 1);
  assert.deepEqual([...deadCables(m).edges], ["e2"]);

  // A split switched off, all to one branch: the others stay.
  const w = (n: number) => n;
  const sp = site(
    [{ id: "sp", kind: "splitter", state: "pass", pass_to: "e1", x: 0, y: 0 }],
    [
      { id: "e0", from: "router", to: "sp" },
      { id: "e1", from: "sp", to: "ea", weight: w(50) },
      { id: "e2", from: "sp", to: "eb", weight: w(50) },
    ],
  );
  assert.equal(linkTo(sp, "svc:svc_a")?.share, 1);
  assert.ok(linkTo(sp, "svc:svc_b")?.off && linkTo(sp, "svc:svc_b")?.share === 0, "the branch nobody takes is connected and off");
  assert.deepEqual([...deadCables(sp).edges], ["e2"]);

  // Everything blocked: every destination stays connected.
  sp.routes.nodes.find((n: any) => n.id === "sp").state = "block";
  assert.ok(linkTo(sp, "svc:svc_a")?.off && linkTo(sp, "svc:svc_b")?.off);
  assert.deepEqual([...deadCables(sp).edges].sort(), ["e1", "e2"]);
});

test("a step only an off cable leads to is unreached, a step another cable reaches is not", () => {
  const site: any = {
    id: "s",
    host: "s.example.com",
    placeholder: { kind: "soon" },
    routes: {
      nodes: [
        { id: "router", kind: "router", x: 0, y: 0 },
        { id: "ban", kind: "ban", state: "pass", x: 0, y: 0 },
        { id: "only", kind: "headers", x: 0, y: 0 },
        { id: "shared", kind: "headers", x: 0, y: 0 },
        { id: "ea", kind: "upstream", service_id: "svc_a", x: 0, y: 0 },
      ],
      edges: [
        { id: "e0", from: "router", to: "ban" },
        { id: "e1", from: "ban", to: "shared" },
        { id: "e2", from: "ban", to: "only", branch: "caught" },
        { id: "e3", from: "only", to: "shared" },
        { id: "e4", from: "shared", to: "ea" },
      ],
    },
  };
  const dead = deadCables(site);
  assert.deepEqual([...dead.nodes], ["only"]);
  assert.deepEqual([...dead.edges].sort(), ["e2", "e3"]);
});

test("a cable to a destination keeps it on the map even when a switch means nothing reaches it", () => {
  const { d, ban } = withBan();
  const wired: any = wire(d, ban, { nodeId: "trap" }, "caught");
  assert.deepEqual(cabledTargets(wired.site).sort(), ["svc:svc_trap", "svc:svc_web"]);
  wired.site.routes.nodes.find((n: any) => n.id === ban).state = "block";
  assert.deepEqual(cabledTargets(wired.site).sort(), ["svc:svc_trap", "svc:svc_web"]);
});

test("once the edge reports on a site, a cable it does not list is drawn idle, not guessed busy", () => {
  const { d, ban } = withBan();
  const wired: any = wire(d, ban, { nodeId: "trap" }, "caught");
  const site = wired.site;
  const caught = site.routes.edges.find((e: any) => e.from === ban && e.branch === "caught");
  const plain = site.routes.edges.find((e: any) => e.from === ban && !e.branch);
  const state = { sites: [site], services: svcs } as any;
  const keys = new Set(analyse(state).targets.keys());
  const out = layout(state, {
    expanded: new Set([site.id]),
    visibleSites: new Set([site.id]),
    visibleTargets: keys,
    focus: null,
    positions: {},
    // only decoys were asked for: the edge lists the caught cable and nothing else
    edgeStats: { [site.id]: { [caught.id]: { rps: 2, p95_ms: 5, error_pct: 0 } } },
  } as any);
  const byEdge = (id: string) => out.edges.find((e: any) => e.data?.edgeId === id) as any;
  assert.equal(byEdge(plain.id).data.idle, true, "the way on carries nothing");
  assert.equal(byEdge(plain.id).data.rps, 0);
  assert.equal(byEdge(caught.id).data.idle, false, "the caught cable is busy");
});

test("a site whose cable was moved straight to a service still has that destination", () => {
  // routes.entry: requests start at the service, and never meet the router.
  const site: any = {
    id: "s",
    host: "s.example.com",
    placeholder: { kind: "soon" },
    routes: {
      entry: "ea",
      nodes: [
        { id: "router", kind: "router", x: 0, y: 0 },
        { id: "ea", kind: "upstream", service_id: "svc_a", x: 0, y: 0 },
      ],
      edges: [],
    },
  };
  const link = linkTo(site, "svc:svc_a");
  assert.ok(link, "the site is cabled to the service");
  assert.equal(link.share, 1);
  // The same through a step the cable was moved to.
  site.routes.nodes.push({ id: "h", kind: "headers", x: 0, y: 0 });
  site.routes.edges.push({ id: "e1", from: "h", to: "ea" });
  site.routes.entry = "h";
  assert.equal(linkTo(site, "svc:svc_a")?.share, 1);
});

test("a site with its cable removed keeps its destinations, with nothing going to them", () => {
  const { d } = withBan();
  const site = JSON.parse(JSON.stringify(d));
  // A step in front of the router, and the site's cable to it taken away.
  site.routes.nodes.push({ id: "lim", kind: "limit", limit_rps: 5, x: 0, y: 0 });
  site.routes.edges.push({ id: "ef", from: "lim", to: "router" });
  site.routes.unplugged = true;
  const l = linkTo(site, "svc:svc_web");
  assert.ok(l, "the destination is still connected");
  assert.equal(l.share, 0);
  assert.equal(l.off, true);
});

/* ---------------- nothing connects by itself ---------------- */

// site → clean → firewall → router → service: the two steps in front of every route.
const frontSite = (): any => ({
  id: "s",
  host: "s.example.com",
  placeholder: { kind: "soon" },
  routes: {
    nodes: [
      { id: "router", kind: "router", x: 0, y: 0 },
      { id: "clean", kind: "clean", x: 0, y: 0 },
      { id: "fw", kind: "firewall", x: 0, y: 0 },
      { id: "ea", kind: "upstream", service_id: "svc_a", x: 0, y: 0 },
    ],
    edges: [
      { id: "c1", from: "clean", to: "fw" },
      { id: "c2", from: "fw", to: "router" },
      { id: "c3", from: "router", to: "ea" },
    ],
  },
});

test("cutting the cable between two steps in front does not move the site's cable", () => {
  const site = frontSite();
  assert.equal(frontCable(site)?.to, "clean", "the site's cable goes to the first step");
  const cut = unwire(site, "c1");
  assert.equal(frontCable(cut)?.to, "clean", "it stays on that step; it did not jump to the firewall");
  assert.equal(cut.routes.edges.some((e: any) => e.to === "fw"), false, "the firewall has no cable in: it stays on the map, not connected");
  assert.ok(cut.routes.edges.some((e: any) => e.id === "c2"), "its own way on is untouched");
  assert.equal(cut.routes.edges.length, 2, "only the one cable went");
});

test("cutting the last step's cable to the router, or moving a cable's end, does not move the site's cable either", () => {
  const cutLast = unwire(frontSite(), "c2");
  assert.equal(frontCable(cutLast)?.to, "clean");

  const moved: any = reroute(frontSite(), "c1", { nodeId: "ea" });
  assert.ok(!moved.error, moved.error);
  assert.equal(frontCable(moved.site)?.to, "clean");
});

test("a cut that leaves the first step alone does not pin anything", () => {
  const site = frontSite();
  const cut = unwire(site, "c3"); // the router's way on: the front chain is the same
  assert.equal(cut.routes.entry, undefined);
  assert.equal(frontCable(cut)?.to, "clean");
});

test("a match on where a request comes from: its menu entry, its words, and its two cables", () => {
  const { kind, props } = stepChoices.match_origin;
  assert.equal(kind, "match");
  assert.equal(props.match_on, "origin");
  assert.equal(props.value, "tunnel");
  assert.equal(matchLabel({ id: "m", kind: "match", match_on: "origin", value: "tunnel", x: 0, y: 0 } as any), "from tunnel");
  assert.equal(matchLabel({ id: "m", kind: "match", match_on: "origin", value: "tunnel,lan,local", x: 0, y: 0 } as any), "from tunnel, LAN, this machine");
  assert.equal(matchLabel({ id: "m", kind: "match", match_on: "origin", value: "internet,address", conn_from: ["10.0.1.0/24"], x: 0, y: 0 } as any), "from the internet, 10.0.1.0/24");
  assert.equal(stepLabel({ id: "m", kind: "match", match_on: "origin", value: "tunnel", x: 0, y: 0 } as any), "If from tunnel");
  assert.equal(matchLabel({ id: "m", kind: "match", match_on: "origin", value: "tunnel,lan", tunnel_from: ["10.0.1.0/24"], x: 0, y: 0 } as any), "from tunnel 10.0.1.0/24, LAN");

  // Further along a route it has a way for what matches and one for the rest; nothing is wired for you.
  const res: any = addStep(viaService("a", "svc_web"), "match_origin");
  assert.ok(!res.error, res.error);
  const m = res.site.routes.nodes.find((n: any) => n.id === res.nodeId);
  assert.equal(m.match_on, "origin");
  assert.equal(res.site.routes.edges.filter((e: any) => e.from === res.nodeId).length, 1, "only the cable the add made");
});

test("a decoy path is read the way the edge reads it", () => {
  for (const p of ["/.env", "/.env.local", "/.git/config", "/phpmyadmin/index.php", "/server-status"]) assert.ok(pathHits(p, BAN_PATHS), `${p} is a decoy`);
  for (const p of ["/", "/shop", "/environment", "/.well-known/acme-challenge/x"]) assert.ok(!pathHits(p, BAN_PATHS), `${p} is not`);
  assert.ok(pathHits("/api/v1", ["/api"]) && !pathHits("/apis", ["/api"]), "a path covers what is under it, not what only starts the same");
});
