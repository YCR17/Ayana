// Real traffic through a real Ayana binary, step by step: volume, concurrency, request bodies,
// a service killed mid-traffic and brought back, live route changes, and what the edge itself
// records about each request (by ray ID).
//
// It starts its own throwaway edge (temporary database, random API token, free ports), sets
// routes the way the dashboard saves them (POST /v1/changeset), and stops the edge at the end.
//
//   pnpm test:traffic                      builds the engine, then runs this
//   node tests/e2e/traffic.mjs [--build] [path/to/ayana]
//
// The in-process Go version (go test ./internal/e2e/) checks the same steps on every test run;
// this one adds the real binary, more volume and a service that comes back after its health check.

import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const args = process.argv.slice(2);
// --build: build the engine first (bin/ayana, bin/ayana.exe on Windows); otherwise use the one given, or bin/ayana.
const BUILT = path.join(ROOT, "bin", process.platform === "win32" ? "ayana.exe" : "ayana");
const BIN = args.find((a) => !a.startsWith("--")) ?? BUILT;
if (args.includes("--build")) {
  const b = spawnSync("go", ["build", "-o", BUILT, "./cmd/ayana"], { cwd: ROOT, stdio: "inherit" });
  if (b.status !== 0) process.exit(b.status ?? 1);
}
const HOST = "traffic.test";
const TOKEN = "e2e-" + randomBytes(12).toString("hex");

/* ---------------- ports and the edge ---------------- */

const freePort = () =>
  new Promise((ok) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => ok(port));
    });
  });

let PROXY, ADMIN, edgeProc, tmpDir;
const PORTS = {};

async function startEdge() {
  if (!fs.existsSync(BIN)) throw new Error(`No engine at ${BIN}. Build it first: go build -o ${path.relative(ROOT, BIN)} ./cmd/ayana`);
  [PROXY, ADMIN] = [await freePort(), await freePort()];
  const https = await freePort();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ayana-e2e-"));
  edgeProc = spawn(BIN, ["-db", path.join(tmpDir, "e2e.db"), "-proxy", `127.0.0.1:${PROXY}`, "-https", `127.0.0.1:${https}`, "-admin", `127.0.0.1:${ADMIN}`], {
    env: { ...process.env, AYANA_TOKEN: TOKEN },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  edgeProc.stderr.on("data", (c) => (stderr += c));
  for (let i = 0; i < 100; i++) {
    try {
      if ((await api("GET", "/v1/domains")).status === 200) return;
    } catch {
      // not listening yet
    }
    if (edgeProc.exitCode !== null) throw new Error(`the edge exited: ${stderr}`);
    await sleep(100);
  }
  throw new Error(`the edge did not start: ${stderr}`);
}

/** Stop the edge and remove its database, once the process has let go of the file. */
async function stopEdge() {
  if (edgeProc && edgeProc.exitCode === null) {
    const exited = new Promise((ok) => edgeProc.once("exit", ok));
    edgeProc.kill();
    await Promise.race([exited, sleep(5000)]);
  }
  if (!tmpDir) return;
  for (let i = 0; i < 20; i++) {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      return;
    } catch {
      await sleep(250); // Windows: the file is still closing
    }
  }
  console.warn(`could not remove ${tmpDir}`);
}

/* ---------------- backends that write down everything they get ---------------- */

const seen = new Map(); // request id → [{ name, method, path, query, headers, bodySha }]
const be = {}; // name → { server, active, peak, delay, calls }
const sha = (s) => createHash("sha256").update(s).digest("hex").slice(0, 16);

function startBackend(name) {
  const st = (be[name] ??= { active: 0, peak: 0, delay: 0, calls: 0 });
  st.server = http.createServer((req, res) => {
    if ((req.headers["user-agent"] ?? "").startsWith("ayana-health")) return res.end("ok");
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const url = new URL(req.url, "http://x");
      const id = req.headers["x-req-id"] ?? "none";
      const list = seen.get(id) ?? [];
      list.push({ name, method: req.method, path: url.pathname, query: url.search, headers: req.headers, bodySha: sha(body) });
      seen.set(id, list);
      st.calls++;
      st.active++;
      st.peak = Math.max(st.peak, st.active);
      const failFor = Number(req.headers["x-fail-attempts"] ?? 0); // fail this many tries of one request
      const wait = Number(url.searchParams.get("ms") ?? st.delay);
      setTimeout(() => {
        st.active--;
        const status = list.length <= failFor ? 502 : 200;
        if (status === 200 && page(name, url.pathname, res)) return;
        res.writeHead(status, { "Content-Type": "application/json", "X-Backend": name, Server: "nginx", "Cache-Control": "public, max-age=60" });
        res.end(JSON.stringify({ from: name, path: url.pathname }));
      }, wait);
    });
  });
  return new Promise((ok) => st.server.listen(PORTS[name], "127.0.0.1", ok));
}
/** The page the backends serve; its links point at /assets and an internal host. */
const PAGE = `<html><link href="/assets/app.css"><script src="/assets/app.js"></script><a href="http://internal:8080/next">next</a></html>`;

/** Paths that look like a real app: HTML, an image, a gzip page, a redirect with a cookie. */
function page(name, p, res) {
  if (p.startsWith("/page")) res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", ETag: '"page-v1"', "X-Backend": name }).end(PAGE);
  else if (p.startsWith("/img")) res.writeHead(200, { "Content-Type": "image/png", "X-Backend": name }).end(PAGE);
  else if (p.startsWith("/gz")) res.writeHead(200, { "Content-Type": "text/html", "Content-Encoding": "gzip", "X-Backend": name }).end(gzipSync(PAGE));
  else if (p === "/login") res.writeHead(302, { Location: "/app/dashboard", "Set-Cookie": "sid=1; Path=/app; HttpOnly", "X-Backend": name }).end();
  else return false;
  return true;
}

function stopBackend(name) {
  return new Promise((ok) => {
    be[name].server.close(ok);
    be[name].server.closeAllConnections();
  });
}
const resetCounts = () => Object.values(be).forEach((b) => ((b.calls = 0), (b.peak = 0), (b.delay = 0)));

/* ---------------- talking to the edge ---------------- */

const agent = new http.Agent({ keepAlive: true, maxSockets: 64 });
function call(port, method, p, headers = {}, body) {
  return new Promise((ok, fail) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: p, headers, agent }, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => ok({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on("error", fail);
    if (body !== undefined) req.write(body);
    req.end();
  });
}
async function api(method, p, body) {
  const r = await call(ADMIN, method, p, { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" }, body ? JSON.stringify(body) : undefined);
  return { status: r.status, json: r.body ? JSON.parse(r.body) : null, raw: r.body };
}
/** One visitor request, followed by its id. */
async function send({ path: p = "/", method = "GET", headers = {}, body }) {
  const id = randomUUID();
  const h = { Host: HOST, "X-Req-Id": id, ...headers };
  if (body !== undefined) h["Content-Length"] = Buffer.byteLength(body);
  else if (method === "POST" || method === "PUT") h["Content-Length"] = 0;
  const r = await call(PROXY, method, p, h, body);
  return { id, status: r.status, from: r.headers["x-backend"], ray: r.headers["ayana-ray"], headers: r.headers, body: r.body, got: seen.get(id) ?? [] };
}
/** Run fn over items, n at a time. */
async function pool(n, items, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: n }, async () => {
      while (i < items.length) {
        const k = i++;
        out[k] = await fn(items[k], k);
      }
    }),
  );
  return out;
}
const range = (n) => Array.from({ length: n }, (_, i) => i);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const count = (xs, f) => xs.filter(f).length;
const pct = (a, b) => Math.round((a / b) * 100);

const services = {}; // backend name → service id
const up = (id, name) => ({ id, kind: "upstream", service_id: services[name] });
const e = (id, from, to, weight) => ({ id, from, to, ...(weight !== undefined ? { weight } : {}) });
let site;
async function route(nodes, edges) {
  const next = { ...site, routes: { nodes: [{ id: "router", kind: "router", x: 0, y: 0 }, ...nodes.map((n) => ({ x: 0, y: 0, ...n }))], edges } };
  const r = await api("POST", "/v1/changeset", { summary: "traffic test", sites: [next] });
  if (r.status !== 200) throw new Error(`save refused: ${r.status} ${r.raw}`);
  site = r.json.sites.find((s) => s.id === site.id);
}
/** What the edge wrote down about a request. */
const record = async (ray) => (await api("GET", `/v1/requests/${ray}`)).json;
async function records(rs, n = 25) {
  return Promise.all(
    rs
      .filter((r) => r.ray)
      .slice(0, n)
      .map(async (r) => ({ r, rec: await record(r.ray) })),
  );
}

/* ---------------- report ---------------- */

const results = [];
async function test(step, what, fn) {
  resetCounts();
  const t = Date.now();
  try {
    const { ok, facts } = await fn();
    results.push({ step, what, ok, facts, ms: Date.now() - t });
  } catch (err) {
    results.push({ step, what, ok: false, facts: err.message, ms: Date.now() - t });
  }
  const r = results.at(-1);
  console.log(`${r.ok ? "PASS" : "FAIL"}  ${step.padEnd(20)} ${what}\n      ${r.facts}  (${r.ms} ms)`);
}
const branchEdges = [e("e1", "router", "m"), e("e2", "m", "b"), e("e3", "router", "a")];
const lb3 = (mode) =>
  route([{ id: "lb", kind: "balance", balance: mode }, up("a", "A"), up("b", "B"), up("c", "C")], [e("e1", "router", "lb"), e("e2", "lb", "a"), e("e3", "lb", "b"), e("e4", "lb", "c")]);

/* ---------------- the tests ---------------- */

async function main() {
  for (const n of ["A", "B", "C"]) PORTS[n] = await freePort();
  await Promise.all(["A", "B", "C"].map(startBackend));
  await startEdge();
  for (const n of ["A", "B", "C"]) {
    const s = await api("POST", "/v1/services", { name: `svc-${n}`, url: `http://127.0.0.1:${PORTS[n]}`, health_path: "/healthz", interval_s: 2, timeout_s: 1 });
    if (s.status !== 201) throw new Error(`service ${n}: ${s.status} ${s.raw}`);
    services[n] = s.json.id;
  }
  const created = await api("POST", "/v1/domains", { host: HOST, cert: { mode: "none" } });
  if (created.status !== 201) throw new Error(`create site: ${created.status} ${created.raw}`);
  site = created.json;

  // Every match: a mix of requests, each must land where the rule says, and the edge must
  // record the same service and the cable it took.
  const matchTest = async (step, node, cases) =>
    test(step, `${cases.length * 50} mixed requests, 20 at a time: each lands where the rule says`, async () => {
      await route([node, up("a", "A"), up("b", "B")], branchEdges);
      const work = cases.flatMap((c) => range(50).map(() => c));
      const rs = await pool(20, work, (c) => send(c.req));
      const wrong = rs.filter((r, i) => r.status !== 200 || r.from !== work[i].want || r.got.length !== 1 || r.got[0].name !== work[i].want);
      const recs = await records(rs.filter((r, i) => work[i].want === "B"));
      const badRec = recs.filter(({ rec }) => rec.upstream !== "svc-B" || !(rec.edges ?? []).includes("e2"));
      return {
        ok: !wrong.length && !badRec.length,
        facts: `${rs.length - wrong.length}/${rs.length} at the right service; to B ${count(rs, (r) => r.from === "B")}, to A ${count(rs, (r) => r.from === "A")}; edge records checked ${recs.length}, wrong ${badRec.length}`,
      };
    });

  await matchTest("Path match", { id: "m", kind: "match", match_on: "path", value: "/api,/v2*" }, [
    { req: { path: "/api" }, want: "B" },
    { req: { path: "/api/orders/7?x=1" }, want: "B" },
    { req: { path: "/v2beta/x" }, want: "B" },
    { req: { path: "/apis" }, want: "A" },
    { req: { path: "/shop" }, want: "A" },
  ]);
  await matchTest("Header match", { id: "m", kind: "match", match_on: "header", header: "X-Dev-Route", value: "budi" }, [
    { req: { headers: { "X-Dev-Route": "budi" } }, want: "B" },
    { req: { headers: { Cookie: "a=1; X-Dev-Route=budi" } }, want: "B" },
    { req: { headers: { "X-Dev-Route": "ani" } }, want: "A" },
    { req: {}, want: "A" },
  ]);
  await matchTest("Method match", { id: "m", kind: "match", match_on: "method", value: "POST,PUT,DELETE" }, [
    { req: { method: "POST", body: '{"order":1}' }, want: "B" },
    { req: { method: "PUT", body: '{"order":2}' }, want: "B" },
    { req: { method: "DELETE" }, want: "B" },
    { req: { method: "GET" }, want: "A" },
    { req: { method: "HEAD" }, want: "A" },
  ]);
  await matchTest("Query match", { id: "m", kind: "match", match_on: "query", header: "preview", value: "" }, [
    { req: { path: "/p?preview" }, want: "B" },
    { req: { path: "/p?a=1&preview=yes" }, want: "B" },
    { req: { path: "/p?previewx=1" }, want: "A" },
    { req: { path: "/p" }, want: "A" },
  ]);
  await matchTest("Visitor address", { id: "m", kind: "match", match_on: "ip", value: "10.0.0.0/8,203.0.113.7" }, [
    { req: { headers: { "X-Forwarded-For": "10.20.30.40" } }, want: "B" },
    { req: { headers: { "X-Forwarded-For": "203.0.113.7" } }, want: "B" },
    { req: { headers: { "X-Forwarded-For": "203.0.113.8" } }, want: "A" },
    { req: { headers: { "X-Forwarded-For": "11.0.0.1" } }, want: "A" },
  ]);
  await matchTest("Country match", { id: "m", kind: "match", match_on: "country", value: "ID,MY" }, [
    { req: { headers: { "CF-Connecting-IP": "198.51.100.1", "CF-IPCountry": "ID" } }, want: "B" },
    { req: { headers: { "CF-Connecting-IP": "198.51.100.2", "CF-IPCountry": "my" } }, want: "B" },
    { req: { headers: { "CF-Connecting-IP": "198.51.100.3", "CF-IPCountry": "SG" } }, want: "A" },
    { req: { headers: { "CF-Connecting-IP": "198.51.100.4" } }, want: "A" },
  ]);
  const jkt = new Date(Date.now() + 7 * 3600e3);
  const hm = (d) => `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
  await matchTest("Time of day (in)", { id: "m", kind: "match", match_on: "schedule", time_from: hm(new Date(jkt - 3600e3)), time_to: hm(new Date(+jkt + 3600e3)), tz: "Asia/Jakarta", days: [jkt.getUTCDay()] }, [
    { req: {}, want: "B" },
  ]);
  await matchTest("Time of day (out)", { id: "m", kind: "match", match_on: "schedule", time_from: hm(new Date(+jkt + 3600e3)), time_to: hm(new Date(+jkt + 7200e3)), tz: "Asia/Jakarta" }, [{ req: {}, want: "A" }]);

  await test("Rewrite path", "300 requests with bodies: the service gets the new path, the same query and the same body", async () => {
    await route([{ id: "rw", kind: "rewrite", strip_prefix: "/api", add_prefix: "/v1" }, up("a", "A")], [e("e1", "router", "rw"), e("e2", "rw", "a")]);
    const work = range(300).map((i) => ({ p: [`/api/users/${i}`, `/api`, `/apix/${i}`][i % 3], q: `?n=${i}&s=%20x`, body: i % 2 ? JSON.stringify({ i, pad: "x".repeat(i * 10) }) : undefined }));
    const want = (p) => (p === "/api" ? "/v1/" : p.startsWith("/api/") ? "/v1" + p.slice(4) : "/v1" + p);
    const rs = await pool(25, work, (w) => send({ path: w.p + w.q, method: w.body ? "POST" : "GET", body: w.body }));
    const bad = rs.filter((r, i) => r.status !== 200 || r.got.length !== 1 || r.got[0].path !== want(work[i].p) || r.got[0].query !== work[i].q || (work[i].body && r.got[0].bodySha !== sha(work[i].body)));
    return { ok: !bad.length, facts: `${300 - bad.length}/300 arrived as expected (path, query, body)` };
  });

  await test("Headers", "300 requests: every one reaches the service with X-Tenant and without X-Debug; every answer has X-Frame-Options and no Server", async () => {
    await route(
      [{ id: "h", kind: "headers", set_request_headers: { "X-Tenant": "acme" }, remove_request_headers: ["X-Debug"], set_response_headers: { "X-Frame-Options": "DENY" }, remove_response_headers: ["Server"] }, up("a", "A")],
      [e("e1", "router", "h"), e("e2", "h", "a")],
    );
    const rs = await pool(25, range(300), (i) => send({ headers: { "X-Debug": "on", "X-Tenant": "spoofed" }, method: i % 3 ? "GET" : "POST", body: i % 3 ? undefined : "x" }));
    const inBad = count(rs, (r) => r.got[0]?.headers["x-tenant"] !== "acme" || "x-debug" in (r.got[0]?.headers ?? {}));
    const outBad = count(rs, (r) => r.headers["x-frame-options"] !== "DENY" || "server" in r.headers);
    return { ok: !inBad && !outBad && rs.every((r) => r.status === 200), facts: `request side wrong ${inBad}/300, answer side wrong ${outBad}/300` };
  });

  await test("Rewrite body", "500 requests: pages and gzip pages rewritten, images untouched, redirects and cookies moved, behind a retry", async () => {
    await route(
      [
        { id: "br", kind: "body_rewrite", location_from: "/app", location_to: "/home/app", body_rules: [{ find: '"/assets/', replace: '"/home/assets/' }, { find: "https?://internal(:\\d+)?", replace: "https://public.example", regex: true }] },
        { id: "r", kind: "retry", retries: 1, timeout_ms: 2000 },
        up("a", "A"),
      ],
      [e("e1", "router", "br"), e("e2", "br", "r"), e("e3", "r", "a")],
    );
    const want = PAGE.replaceAll('"/assets/', '"/home/assets/').replace("http://internal:8080", "https://public.example");
    const kinds = ["page", "gz", "img", "json", "login"];
    const rs = await pool(25, range(500), (i) => {
      const k = kinds[i % 5];
      const headers = { "Accept-Encoding": "gzip, br", Range: "bytes=0-5", ...(i % 10 === 0 ? { "X-Fail-Attempts": "1" } : {}) };
      return send({ path: k === "login" ? "/login" : k === "json" ? `/data/${i}` : `/${k}/${i}`, headers });
    });
    const bad = rs.filter((r, i) => {
      const k = kinds[i % 5];
      if (r.got.some((g) => (g.headers["accept-encoding"] ?? "").includes("br") || g.headers.range)) return true;
      if (k === "page" || k === "gz") return r.status !== 200 || r.body !== want || r.headers["content-encoding"] || r.headers.etag;
      if (k === "img") return r.body !== PAGE;
      if (k === "json") return r.status !== 200 || !r.body.includes('"from":"A"');
      return r.status !== 302 || r.headers.location !== "/home/app/dashboard" || !String(r.headers["set-cookie"]).includes("Path=/home/app");
    });
    const rec = await record(rs[0].ray);
    return { ok: !bad.length && rec.rewrites === 3, facts: `${500 - bad.length}/500 as expected; the edge counted ${rec.rewrites} replacements on a page` };
  });

  await test("Failover", "600 requests, 10 at a time; the main service is killed mid-traffic, then brought back: no visitor sees an error", async () => {
    await route([{ id: "f", kind: "failover" }, up("a", "A"), up("b", "B")], [e("e1", "router", "f"), e("e2", "f", "a"), e("e3", "f", "b")]);
    const p1 = await pool(10, range(300), async (i) => {
      if (i === 200) await stopBackend("A");
      return send({ path: `/f/${i}` });
    });
    const p2 = await pool(10, range(150), (i) => send({ path: `/down/${i}` }));
    await startBackend("A");
    await sleep(3000); // the health check (every 2 s) sees it back
    const p3 = await pool(10, range(150), (i) => send({ path: `/back/${i}` }));
    const bad = count([...p1, ...p2, ...p3], (r) => r.status !== 200);
    return {
      ok: !bad && count(p1.slice(0, 190), (r) => r.from === "A") >= 185 && count(p2, (r) => r.from === "B") === 150 && count(p3, (r) => r.from === "A") === 150,
      facts: `errors ${bad}/600; before: A ${count(p1.slice(0, 200), (r) => r.from === "A")}/200; while A is down: B ${count([...p1.slice(200), ...p2], (r) => r.from === "B")}/250; after A is back: A ${count(p3, (r) => r.from === "A")}/150`,
    };
  });
  await test("Failover", "200 POSTs with bodies, the main answers 502: the backup gets the same body, the visitor gets 200", async () => {
    const bodies = range(200).map((i) => JSON.stringify({ order: i, items: "y".repeat(i * 20) }));
    const rs = await pool(20, bodies, (b) => send({ method: "POST", body: b, headers: { "X-Fail-Attempts": "1" } }));
    const bad = rs.filter((r, i) => r.status !== 200 || r.from !== "B" || r.got.length !== 2 || r.got.some((g) => g.bodySha !== sha(bodies[i])));
    const recs = await records(rs);
    const recBad = recs.filter(({ rec }) => (rec.edges ?? []).join(">") !== "e1>e2>e3");
    return { ok: !bad.length && !recBad.length, facts: `${200 - bad.length}/200 answered by the backup with the body intact; edge records list both cables: ${recs.length - recBad.length}/${recs.length}` };
  });

  await test("Load balance", "in turn, 3 services, 900 requests one at a time: exactly 300 each", async () => {
    await lb3("round_robin");
    const rs = await pool(1, range(900), () => send({}));
    const n = (x) => count(rs, (r) => r.from === x);
    return { ok: n("A") === 300 && n("B") === 300 && n("C") === 300, facts: `A ${n("A")}, B ${n("B")}, C ${n("C")}` };
  });
  await test("Load balance", "in turn, 1500 requests 30 at a time: 30% to 37% each, no errors", async () => {
    const rs = await pool(30, range(1500), () => send({}));
    const n = (x) => pct(count(rs, (r) => r.from === x), 1500);
    return { ok: [n("A"), n("B"), n("C")].every((p) => p >= 30 && p <= 37) && rs.every((r) => r.status === 200), facts: `A ${n("A")}%, B ${n("B")}%, C ${n("C")}%` };
  });
  await test("Load balance", "least busy: A is slow (300 ms), 200 requests 10 at a time: most go to the fast ones", async () => {
    await lb3("least_conn");
    be.A.delay = 300;
    const rs = await pool(10, range(200), () => send({}));
    const a = count(rs, (r) => r.from === "A");
    return { ok: a < 40 && rs.every((r) => r.status === 200), facts: `slow A got ${a}/200, B ${count(rs, (r) => r.from === "B")}, C ${count(rs, (r) => r.from === "C")}` };
  });
  await test("Load balance", "sticky: 60 visitors × 10 requests: every visitor always on one service, all 3 used", async () => {
    await lb3("sticky");
    const work = range(600).map((i) => `198.51.100.${(i % 60) + 1}`);
    const rs = await pool(20, work, (ip) => send({ headers: { "X-Forwarded-For": ip } }));
    const by = new Map();
    rs.forEach((r, i) => by.set(work[i], new Set([...(by.get(work[i]) ?? []), r.from])));
    const moved = [...by.values()].filter((s) => s.size > 1).length;
    const used = new Set(rs.map((r) => r.from));
    return { ok: !moved && used.size === 3, facts: `visitors that switched service: ${moved}/60; services used: ${[...used].sort().join(", ")}` };
  });
  await test("Load balance", "random: 1200 requests: each between 25% and 42%", async () => {
    await lb3("random");
    const rs = await pool(30, range(1200), () => send({}));
    const n = (x) => pct(count(rs, (r) => r.from === x), 1200);
    return { ok: [n("A"), n("B"), n("C")].every((p) => p >= 25 && p <= 42), facts: `A ${n("A")}%, B ${n("B")}%, C ${n("C")}%` };
  });
  await test("Load balance", "one service killed mid-traffic, 600 requests: no visitor sees an error", async () => {
    await lb3("round_robin");
    const rs = await pool(10, range(600), async (i) => {
      if (i === 200) await stopBackend("B");
      return send({});
    });
    await startBackend("B");
    return { ok: rs.every((r) => r.status === 200), facts: `errors ${count(rs, (r) => r.status !== 200)}/600; B answered ${count(rs.slice(250), (r) => r.from === "B")} after it died` };
  });

  await test("Retry", "300 GETs whose first try fails: all 200, each tried exactly twice", async () => {
    await route([{ id: "r", kind: "retry", retries: 2, timeout_ms: 2000 }, up("a", "A")], [e("e1", "router", "r"), e("e2", "r", "a")]);
    const rs = await pool(20, range(300), () => send({ headers: { "X-Fail-Attempts": "1" } }));
    return { ok: rs.every((r) => r.status === 200 && r.got.length === 2), facts: `200s ${count(rs, (r) => r.status === 200)}/300; tries per request: ${[...new Set(rs.map((r) => r.got.length))].join(",")}` };
  });
  await test("Retry", "PUTs with bodies, first try fails: the second try carries the same body", async () => {
    const bodies = range(100).map((i) => JSON.stringify({ put: i, data: "z".repeat(i * 30) }));
    const rs = await pool(20, bodies, (b) => send({ method: "PUT", body: b, headers: { "X-Fail-Attempts": "1" } }));
    const bad = rs.filter((r, i) => r.status !== 200 || r.got.length !== 2 || r.got.some((g) => g.bodySha !== sha(bodies[i])));
    return { ok: !bad.length, facts: `${100 - bad.length}/100 PUTs: both tries had the full body` };
  });
  await test("Retry", "POSTs that fail are not repeated: 100 POSTs, each reaches the service once", async () => {
    const rs = await pool(20, range(100), (i) => send({ method: "POST", body: `{"pay":${i}}`, headers: { "X-Fail-Attempts": "1" } }));
    return { ok: rs.every((r) => r.status === 502 && r.got.length === 1), facts: `calls per POST: ${[...new Set(rs.map((r) => r.got.length))].join(",")}; visitor saw ${[...new Set(rs.map((r) => r.status))].join(",")}` };
  });
  await test("Retry", "time limit 300 ms, 1 retry, service takes 1 s: 504 after about 600 ms, 2 tries", async () => {
    await route([{ id: "r", kind: "retry", retries: 1, timeout_ms: 300 }, up("a", "A")], [e("e1", "router", "r"), e("e2", "r", "a")]);
    const rs = await pool(10, range(30), async () => {
      const t = Date.now();
      const r = await send({ path: "/slow?ms=1000" });
      return { ...r, ms: Date.now() - t };
    });
    const avg = Math.round(rs.reduce((a, r) => a + r.ms, 0) / rs.length);
    return { ok: rs.every((r) => r.status === 504 && r.got.length === 2) && avg < 900, facts: `statuses ${[...new Set(rs.map((r) => r.status))].join(",")}, tries ${[...new Set(rs.map((r) => r.got.length))].join(",")}, average ${avg} ms` };
  });

  await test("Rate limit (route)", "10 a second, burst 10: 50 at once from one visitor, 50 from 50 others; then a second later", async () => {
    await route([{ id: "l", kind: "limit", limit_rps: 10, limit_burst: 10 }, up("a", "A")], [e("e1", "router", "l"), e("e2", "l", "a")]);
    const one = await pool(50, range(50), () => send({ headers: { "X-Forwarded-For": "198.51.100.77" } }));
    const many = await pool(50, range(50), (i) => send({ headers: { "X-Forwarded-For": `198.51.101.${i + 1}` } }));
    await sleep(1100);
    const later = await pool(5, range(5), () => send({ headers: { "X-Forwarded-For": "198.51.100.77" } }));
    const passed = count(one, (r) => r.status === 200);
    const leaked = count(one, (r) => r.status === 429 && r.got.length > 0);
    const recs = await records(one.filter((r) => r.status === 429), 10);
    return {
      ok: passed >= 10 && passed <= 12 && !leaked && many.every((r) => r.status === 200) && later.every((r) => r.status === 200) && recs.every(({ rec }) => rec.blocked === "rate_limit"),
      facts: `one visitor: ${passed} through, ${count(one, (r) => r.status === 429)} got 429 (reached the service: ${leaked}); 50 others: ${count(many, (r) => r.status === 200)} ok; a second later: ${count(later, (r) => r.status === 200)}/5`,
    };
  });

  await test("Login (route)", "300 requests: none, wrong, right; only the right ones reach the service, without the password", async () => {
    await route([{ id: "in", kind: "login", login_user: "ops", login_password: "open-sesame-42" }, up("a", "A")], [e("e1", "router", "in"), e("e2", "in", "a")]);
    const auth = (p) => ({ Authorization: "Basic " + Buffer.from(`ops:${p}`).toString("base64") });
    const kinds = range(300).map((i) => ["none", "wrong", "right"][i % 3]);
    const rs = await pool(30, kinds, (k) => send({ headers: k === "none" ? {} : auth(k === "right" ? "open-sesame-42" : "guess") }));
    const bad = rs.filter((r, i) => (kinds[i] === "right" ? r.status !== 200 || r.got.length !== 1 || "authorization" in r.got[0].headers : r.status !== 401 || r.got.length !== 0));
    const recs = await records(rs.filter((r) => r.status === 401), 10);
    const view = await api("GET", `/v1/domains/${site.id}`);
    const secretOut = view.raw.includes("open-sesame") || view.raw.includes("$2a$");
    return {
      ok: !bad.length && recs.every(({ rec }) => rec.blocked === "auth") && !secretOut,
      facts: `${300 - bad.length}/300 as expected; logged as auth: ${recs.every(({ rec }) => rec.blocked === "auth")}; password or hash in the API answer: ${secretOut}`,
    };
  });

  await test("Cache (route)", "TTL 2 s: 1 warm-up, then 300 GETs 30 at a time hit the cache; after the TTL the service is asked again", async () => {
    await route([{ id: "c", kind: "cache", cache_ttl_s: 2 }, up("a", "A")], [e("e1", "router", "c"), e("e2", "c", "a")]);
    await send({ path: "/catalog" });
    const rs = await pool(30, range(300), () => send({ path: "/catalog" }));
    const calls1 = be.A.calls;
    await pool(1, range(20), (i) => send({ path: `/catalog?page=${i % 4}` }));
    await sleep(2300);
    const after = await send({ path: "/catalog" });
    const recs = await records(rs, 10);
    return {
      ok: calls1 === 1 && rs.every((r) => r.headers["ayana-cache"] === "HIT") && be.A.calls === 6 && after.headers["ayana-cache"] === "MISS" && recs.every(({ rec }) => rec.cache === "HIT"),
      facts: `service calls for 301 identical GETs: ${calls1}; 4 pages ×5: ${be.A.calls - calls1 - 1} calls; after TTL: ${after.headers["ayana-cache"]}`,
    };
  });
  await test("Cache (route)", "never shared: 100 GETs with a cookie and 100 POSTs all reach the service", async () => {
    const rs = await pool(20, range(200), (i) => (i % 2 ? send({ path: "/me", headers: { Cookie: "session=u" + i } }) : send({ path: "/me", method: "POST", body: "x" })));
    return { ok: be.A.calls === 200 && rs.every((r) => r.headers["ayana-cache"] !== "HIT"), facts: `service calls ${be.A.calls}/200` };
  });

  await test("Maintenance", "300 requests, a third from the office range: only the office reaches the service", async () => {
    await route([{ id: "m", kind: "maintenance", mock_body: "Back at 22:00", allow_ips: ["10.0.0.0/8"] }, up("a", "A")], [e("e1", "router", "m"), e("e2", "m", "a")]);
    const rs = await pool(30, range(300), (i) => send({ headers: { "X-Forwarded-For": i % 3 === 0 ? `10.1.1.${i % 250}` : `198.51.100.${i % 250}` } }));
    const office = rs.filter((_, i) => i % 3 === 0);
    const pub = rs.filter((_, i) => i % 3 !== 0);
    return {
      ok: office.every((r) => r.status === 200 && r.got.length === 1) && pub.every((r) => r.status === 503 && r.got.length === 0 && r.body.includes("Back at 22:00")),
      facts: `office ${count(office, (r) => r.status === 200)}/${office.length} through; public ${count(pub, (r) => r.status === 503)}/${pub.length} got the page`,
    };
  });

  await test("Waiting room", "at most 5 at once, 60 visitors at the same time, service takes 400 ms: never more than 5 inside", async () => {
    await route([{ id: "w", kind: "waitroom", max_active: 5 }, up("a", "A")], [e("e1", "router", "w"), e("e2", "w", "a")]);
    be.A.delay = 400;
    const rs = await pool(60, range(60), () => send({}));
    const served = count(rs, (r) => r.status === 200);
    const waited = rs.filter((r) => r.status === 503);
    be.A.delay = 0;
    const after = await pool(5, range(10), () => send({}));
    return {
      ok: be.A.peak <= 5 && served >= 5 && served + waited.length === 60 && waited.every((r) => r.headers["refresh"] === "10" && r.got.length === 0) && after.every((r) => r.status === 200),
      facts: `service peak at once: ${be.A.peak}; served ${served}, waited ${waited.length}; afterwards ${count(after, (r) => r.status === 200)}/10`,
    };
  });

  await test("Live changes", "1500 requests while the route is changed 15 times: no request fails", async () => {
    const shapes = [
      [[{ id: "s", kind: "splitter" }, up("a", "A"), up("b", "B")], [e("e1", "router", "s"), e("e2", "s", "a", 50), e("e3", "s", "b", 50)]],
      [[{ id: "lb", kind: "balance" }, up("a", "A"), up("c", "C")], [e("e1", "router", "lb"), e("e2", "lb", "a"), e("e3", "lb", "c")]],
      [[{ id: "rw", kind: "rewrite", add_prefix: "/v2" }, up("b", "B")], [e("e1", "router", "rw"), e("e2", "rw", "b")]],
    ];
    await route(...shapes[0]);
    const changer = (async () => {
      for (let i = 1; i <= 15; i++) {
        await route(...shapes[i % 3]);
        await sleep(60);
      }
    })();
    const rs = await pool(20, range(1500), () => send({ path: "/live" }));
    await changer;
    const bad = rs.filter((r) => r.status !== 200);
    return { ok: !bad.length, facts: `failed ${bad.length}/1500${bad.length ? `; got ${[...new Set(bad.map((r) => `${r.status} ${r.body.trim().slice(0, 60)}`))].join(" | ")}` : ""}` };
  });

  await test("Edge counters", "a chain under steady traffic: the per-cable numbers and the request log match what was sent", async () => {
    await route(
      [{ id: "m", kind: "match", match_on: "path", value: "/api" }, { id: "rw", kind: "rewrite", strip_prefix: "/api" }, { id: "lb", kind: "balance" }, up("a", "A"), up("b", "B")],
      [e("k1", "router", "m"), e("k2", "m", "rw"), e("k3", "rw", "lb"), e("k4", "lb", "a"), e("k5", "lb", "b"), e("k6", "router", "a")],
    );
    await sleep(1100);
    const t0 = Date.now();
    const rs = [];
    while (Date.now() - t0 < 3000) rs.push(...(await pool(10, range(20), () => send({ path: "/api/x" }))));
    await sleep(1500);
    const stats = (await api("GET", `/v1/domains/${site.id}/edges`)).json ?? {};
    const log = (await api("GET", `/v1/domains/${site.id}/requests?limit=50`)).json ?? [];
    const n = (k) => Math.round((stats[k]?.rps ?? 0) * 10); // a 10-second average
    const paths = log.filter((x) => x.path === "/api/x").map((x) => (x.edges ?? []).join(">"));
    const near = (a, b) => Math.abs(a - b) <= Math.max(2, b * 0.03);
    return {
      ok: near(n("k1"), rs.length) && near(n("k3"), rs.length) && near(n("k4") + n("k5"), rs.length) && paths.length > 0 && paths.every((p) => /^k1>k2>k3>k[45]$/.test(p)),
      facts: `sent ${rs.length}; counted on k1 ${n("k1")}, k3 ${n("k3")}, k4+k5 ${n("k4") + n("k5")}`,
    };
  });

  await api("DELETE", `/v1/domains/${site.id}`);
}

let code = 0;
try {
  await main();
} catch (err) {
  console.error(err);
  code = 2;
} finally {
  await stopEdge();
  await Promise.all(Object.keys(be).map((n) => be[n].server.listening && stopBackend(n)));
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(code || (failed.length ? 1 : 0));
