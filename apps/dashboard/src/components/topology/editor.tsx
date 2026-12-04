"use client";

import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { ReactFlow, ReactFlowProvider, useReactFlow, type OnSelectionChangeParams } from "@xyflow/react";
import { Check, Container, Link2, Maximize2, Plus, Server } from "lucide-react";
import { features } from "@/lib/features";
import { useServices } from "@/lib/services-store";
import { api, apiEnabled, type ApiError } from "@/lib/api";
import { useEdgeData } from "@/lib/edge-data";
import { toApiPipeline } from "@/lib/adapt";
import { toRoutes } from "./graph";
import type { Domain } from "@/lib/types";
import { containers } from "@/lib/mock";
import { cn } from "@/lib/format";
import { healthTone, toneText } from "@/components/ui/badge";
import { MotionToggle } from "@/components/ui/motion-toggle";
import { createEditorStore, EditorContext, useEditor } from "./store";
import { kindMeta, nodeTypes } from "./nodes";
import { edgeTypes } from "./edge";
import { Drawer } from "./inspector";
import type { FlowEdge, FlowNode, FlowNodeData, NodeKind } from "./graph";

const steps: { kind: NodeKind; hint: string }[] = [
  { kind: "splitter", hint: "Canary or blue-green" },
  { kind: "match", hint: "Send one developer elsewhere" },
  { kind: "mirror", hint: "Test a new version on real traffic" },
  { kind: "chaos", hint: "Add delay or errors" },
];

const urlRe = /^(https?:\/\/)?([a-z0-9.-]+|\[[0-9a-f:]+\])(:\d{1,5})?(\/.*)?$/i;

function MenuItem({ icon: Icon, label, hint, onClick, open }: { icon: typeof Plus; label: string; hint: string; onClick: () => void; open?: boolean }) {
  return (
    <button type="button" onClick={onClick} aria-expanded={open} className={cn("flex w-full items-center gap-3 px-4 py-2 text-left transition-colors duration-150 hover:bg-surface", open && "bg-surface")}>
      <Icon size={16} strokeWidth={1.6} className="text-muted" />
      <span className="min-w-0">
        <span className="block font-medium">{label}</span>
        <span className="block text-[12.5px] text-muted">{hint}</span>
      </span>
    </button>
  );
}

function AddMenu({ onAdd }: { onAdd: (kind: NodeKind, data?: Partial<FlowNodeData>) => void }) {
  const [open, setOpen] = useState(false);
  const [panel, setPanel] = useState<null | "address" | "container" | "service">(null);
  const [addr, setAddr] = useState("");
  const [addrName, setAddrName] = useState("");
  const [saveAsService, setSaveAsService] = useState(true);
  const [addrErr, setAddrErr] = useState<string | null>(null);
  const [find, setFind] = useState("");
  const nodes = useEditor((s) => s.nodes);
  const allServices = useServices((s) => s.items);
  const addService = useServices((s) => s.add);
  const onCanvas = new Set(nodes.map((n) => n.data.title));
  const free = containers.filter((c) => !onCanvas.has(c.name) && c.health !== "down");
  const freeServices = allServices.filter((s) => !onCanvas.has(s.name) && s.name.includes(find.trim().toLowerCase()));
  const ref = useRef<HTMLDivElement>(null);

  const addAddress = () => {
    const raw = addr.trim();
    if (!urlRe.test(raw)) return setAddrErr("Write a URL or host:port, like http://10.0.0.5:8080");
    const url = /^https?:\/\//i.test(raw) ? raw : `http://${raw}`;
    const host = url.replace(/^https?:\/\//i, "").split("/")[0];
    // Service names allow letters, digits, dots, dashes and underscores; "10.0.0.5:8080" → "10.0.0.5-8080".
    const name = (addrName.trim() || host).replace(/[^A-Za-z0-9._-]/g, "-");
    if (saveAsService) {
      if (allServices.some((s) => s.name === name)) return setAddrErr(`A service named ${name} exists; pick it from Services above`);
      addService({ name, url, health_path: "/healthz", interval_s: 10, timeout_s: 3, skip_tls_verify: false, tags: [] })
        .then((s) => {
          pick("upstream", { title: s.name, target: url, source: "service", service_id: s.id, health: s.health, drain_timeout_sec: 30, health_path: s.health_path });
          setAddr("");
          setAddrName("");
        })
        .catch((e: Error) => setAddrErr(e.message));
      return;
    }
    pick("upstream", { title: name, target: url, source: "address", health: "healthy", drain_timeout_sec: 30, health_path: "/" });
    setAddr("");
    setAddrName("");
  };

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", esc);
    };
  }, [open]);

  function pick(kind: NodeKind, data?: Partial<FlowNodeData>) {
    onAdd(kind, data);
    setOpen(false);
    setPanel(null);
  }

  return (
    <div ref={ref} className="relative">
      <button type="button" className="btn btn--primary" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <Plus size={15} /> Add
      </button>
      {open && (
        <div className="absolute top-11 left-0 z-20 max-h-[70vh] w-[340px] overflow-y-auto rounded-2xl border border-line bg-bg py-2 shadow-[0_20px_48px_rgba(17,17,17,0.12)]">
          <p className="label px-4 pt-2 pb-1">Send traffic to</p>
          <MenuItem icon={Server} label="A service" hint={`${allServices.length} registered · any URL you added`} open={panel === "service"} onClick={() => setPanel(panel === "service" ? null : "service")} />
          {panel === "service" && (
            <div className="pb-2">
              <label htmlFor="find-svc" className="sr-only">
                Find a service
              </label>
              <input id="find-svc" autoFocus className="input mx-4 mb-1 w-[calc(100%-32px)]" placeholder="Find a service" value={find} onChange={(e) => setFind(e.target.value)} />
              {freeServices.length === 0 && <p className="px-11 py-2 text-[13px] text-muted">No other service. Add a new address below.</p>}
              {freeServices.slice(0, 8).map((s) => (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => pick("upstream", { title: s.name, target: s.url, source: "service", service_id: s.id, health: s.health, drain_timeout_sec: 30, health_path: s.health_path })}
                  className="flex w-full items-center gap-3 py-2 pr-4 pl-11 text-left transition-colors duration-150 hover:bg-surface"
                >
                  <span className={cn("font-medium", toneText[healthTone(s.health)])}>{s.name}</span>
                  <span className="ml-auto truncate text-[12.5px] text-muted">{s.url.replace(/^https?:\/\//, "")}</span>
                </button>
              ))}
            </div>
          )}
          <MenuItem icon={Link2} label="A new address" hint="Type a URL or host:port" open={panel === "address"} onClick={() => setPanel(panel === "address" ? null : "address")} />
          {panel === "address" && (
            <form
              className="flex flex-col gap-2 px-4 pt-1 pb-3"
              onSubmit={(e) => {
                e.preventDefault();
                addAddress();
              }}
            >
              <label htmlFor="new-addr" className="sr-only">
                Address
              </label>
              <input
                id="new-addr"
                autoFocus
                className="input"
                placeholder="http://10.0.0.5:8080"
                value={addr}
                aria-invalid={!!addrErr}
                onChange={(e) => {
                  setAddr(e.target.value);
                  setAddrErr(null);
                }}
              />
              <label htmlFor="new-addr-name" className="sr-only">
                Name
              </label>
              <input id="new-addr-name" className="input" placeholder="Name (optional), e.g. backend-abc" value={addrName} onChange={(e) => setAddrName(e.target.value)} />
              <label className="flex items-center gap-2 text-[13px] text-ink-2">
                <input type="checkbox" checked={saveAsService} onChange={(e) => setSaveAsService(e.target.checked)} className="accent-[var(--accent)]" />
                Save it as a service, to reuse on other sites
              </label>
              {addrErr && <p className="text-[12.5px] text-err">{addrErr}</p>}
              <button type="submit" className="btn btn--primary self-start">
                Add to this route
              </button>
            </form>
          )}
          {/* Docker discovery, hidden for now: lib/features.ts */}
          {features.docker && (
            <MenuItem icon={Container} label="A container" hint={free.length ? `${free.length} found on Docker` : "None free right now"} open={panel === "container"} onClick={() => setPanel(panel === "container" ? null : "container")} />
          )}
          {features.docker && panel === "container" && (
            <div className="pb-2">
              {free.length === 0 && <p className="px-11 py-2 text-[13px] text-muted">Every running container is already on this route.</p>}
              {free.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => pick("upstream", { title: c.name, target: `http://${c.ip}:${c.port}`, health: c.health, image: c.image, source: "container", drain_timeout_sec: 30, health_path: "/" })}
                  className="flex w-full items-center gap-3 py-2 pr-4 pl-11 text-left transition-colors duration-150 hover:bg-surface"
                >
                  <span className={cn("font-medium", toneText[healthTone(c.health)])}>{c.name}</span>
                  <span className="ml-auto text-[12.5px] text-muted">
                    {c.ip}:{c.port}
                  </span>
                </button>
              ))}
            </div>
          )}
          <MenuItem icon={kindMeta.redirect.icon} label="A redirect" hint="Send visitors to another URL" onClick={() => pick("redirect")} />
          <MenuItem icon={kindMeta.mock.icon} label="A fixed response" hint="Mock an endpoint that isn’t built yet" onClick={() => pick("mock")} />

          <div className="my-2 h-px bg-line" />
          <p className="label px-4 pt-2 pb-1">Shape traffic</p>
          {steps.map(({ kind, hint }) => (
            <MenuItem key={kind} icon={kindMeta[kind].icon} label={kindMeta[kind].label} hint={hint} onClick={() => pick(kind)} />
          ))}
        </div>
      )}
    </div>
  );
}

function Canvas() {
  const nodes = useEditor((s) => s.nodes);
  const edges = useEditor((s) => s.edges);
  const onNodesChange = useEditor((s) => s.onNodesChange);
  const onEdgesChange = useEditor((s) => s.onEdgesChange);
  const onConnect = useEditor((s) => s.onConnect);
  const isValidConnection = useEditor((s) => s.isValidConnection);
  const select = useEditor((s) => s.select);
  const addNode = useEditor((s) => s.addNode);
  const live = useEditor((s) => s.live);
  const toggleLive = useEditor((s) => s.toggleLive);
  const tick = useEditor((s) => s.tick);
  const setEdgeStats = useEditor((s) => s.setEdgeStats);
  const domainId = useEditor((s) => s.domain.id);
  const fromEdge = useEditor((s) => apiEnabled && !!s.domain.raw);
  const { screenToFlowPosition, fitView } = useReactFlow();
  const wrap = useRef<HTMLDivElement>(null);

  // Numbers on the cables: real per-cable stats from the edge, or a simulation for samples.
  useEffect(() => {
    if (!live) return;
    if (!fromEdge) {
      const t = setInterval(tick, 2000);
      return () => clearInterval(t);
    }
    const pull = () =>
      api
        .get<Record<string, { rps: number; p95_ms: number; error_pct: number }>>(`/v1/domains/${domainId}/edges`)
        .then(setEdgeStats)
        .catch(() => {});
    void pull();
    const t = setInterval(pull, 2000);
    return () => clearInterval(t);
  }, [live, tick, fromEdge, domainId, setEdgeStats]);

  // A station opens its pipeline check; the visitor ends and the router open nothing.
  const pickNode = useCallback(
    (n: FlowNode) => {
      if (n.data.kind === "station") select({ type: "slot", id: n.data.slot! });
      else if (n.data.kind === "terminal" || n.data.kind === "router") select(null);
      else select({ type: "node", id: n.id });
    },
    [select],
  );

  const onSelectionChange = useCallback(
    ({ nodes: n, edges: e }: OnSelectionChangeParams<FlowNode, FlowEdge>) => {
      if (n[0]) pickNode(n[0]);
      else if (e[0] && e[0].type !== "rail") select({ type: "edge", id: e[0].id });
    },
    [select, pickNode],
  );

  const addAtCenter = (kind: NodeKind, data?: Partial<FlowNodeData>) => {
    const r = wrap.current!.getBoundingClientRect();
    const p = screenToFlowPosition({ x: r.left + r.width * 0.42, y: r.top + r.height / 2 });
    addNode(kind, { x: p.x - 92, y: p.y - 28 }, data);
  };

  return (
    <div ref={wrap} className="absolute inset-0">
      <ReactFlow<FlowNode, FlowEdge>
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        onConnect={onConnect}
        isValidConnection={isValidConnection}
        onSelectionChange={onSelectionChange}
        onNodeClick={(_, n) => pickNode(n)}
        onEdgeClick={(_, e) => e.type !== "rail" && select({ type: "edge", id: e.id })}
        onPaneClick={() => select(null)}
        fitView
        fitViewOptions={{ padding: 0.3, maxZoom: 1.1 }}
        minZoom={0.4}
        maxZoom={1.6}
        deleteKeyCode={["Backspace", "Delete"]}
        proOptions={{ hideAttribution: true }}
      />

      <div className="absolute top-5 left-5 flex items-center gap-1 md:left-8">
        <AddMenu onAdd={addAtCenter} />
        <button type="button" className="btn btn--quiet size-9 px-0" aria-label="Fit to screen" title="Fit" onClick={() => fitView({ padding: 0.3, maxZoom: 1.1, duration: 300 })}>
          <Maximize2 size={15} />
        </button>
        <MotionToggle running={live} onToggle={toggleLive} />
      </div>
    </div>
  );
}

function ApplyBar() {
  const changes = useEditor((s) => s.changes);
  const version = useEditor((s) => s.version);
  const discard = useEditor((s) => s.discard);
  const apply = useEditor((s) => s.apply);
  const selection = useEditor((s) => s.selection);
  const store = useContext(EditorContext)!;
  const [open, setOpen] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [problems, setProblems] = useState<string[]>([]);

  // With the edge: validate, store as the next version and swap routes, all on the server.
  const applyNow = async () => {
    setOpen(false);
    setProblems([]);
    const st = store.getState();
    if (!(apiEnabled && st.domain.raw)) {
      apply();
      setToast(`Live as v${version + 1}`);
      setTimeout(() => setToast(null), 3000);
      return;
    }
    setBusy(true);
    try {
      const config = { ...st.domain.raw, pipeline: toApiPipeline(st.pipeline), routes: toRoutes(st.nodes, st.edges) };
      const saved = await api.put<{ version: number }>(`/v1/domains/${st.domain.id}`, { config, summary: st.changes.join("; ").slice(0, 240) });
      apply();
      setToast(`Live as v${saved.version} · routes swapped, no reload`);
      // Reload the canvas from what the edge stored, once the confirmation has been seen.
      setTimeout(() => void useEdgeData.getState().refresh(), 1500);
    } catch (e) {
      const err = e as ApiError;
      setProblems(err.problems?.length ? err.problems.map((p) => p.message) : [err.message]);
    } finally {
      setBusy(false);
    }
  };

  const visible = changes.length > 0 || toast;

  return (
    <div
      className={cn(
        "absolute bottom-5 z-[5] -translate-x-1/2 transition-[opacity,transform,left] duration-200",
        selection ? "left-[calc(50%-210px)]" : "left-1/2",
        visible ? "opacity-100" : "pointer-events-none translate-y-2 opacity-0",
      )}
    >
      <div className="relative flex items-center gap-4 rounded-full bg-ink py-1.5 pr-1.5 pl-5 text-[14px] text-white">
        {toast && changes.length === 0 ? (
          <span className="flex items-center gap-2 py-1.5 pr-3.5">
            <Check size={15} /> {toast}
          </span>
        ) : (
          <>
            <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} className="link">
              {changes.length} {changes.length === 1 ? "change" : "changes"}
            </button>
            <button type="button" onClick={discard} className="text-white/60 transition-colors hover:text-white">
              Discard
            </button>
            <button type="button" disabled={busy} onClick={() => void applyNow()} className="btn btn--accent h-8 rounded-full">
              {busy ? "Applying…" : "Apply"}
            </button>
            {problems.length > 0 && (
              <ul role="alert" className="absolute bottom-12 left-0 w-[360px] rounded-lg border border-err/30 bg-bg px-4 py-3 text-[13px] text-err shadow-[0_16px_40px_rgba(17,17,17,0.08)]">
                <li className="mb-1 font-medium">The edge refused this version</li>
                {problems.map((p, i) => (
                  <li key={i}>· {p}</li>
                ))}
              </ul>
            )}
            {open && (
              <ol className="absolute bottom-12 left-0 w-[320px] rounded-lg border border-line bg-bg py-2 text-ink shadow-[0_16px_40px_rgba(17,17,17,0.08)]">
                {changes.map((c, i) => (
                  <li key={i} className="flex gap-3 px-4 py-1.5 text-[13px]">
                    <span className="num w-4 text-muted">{i + 1}</span>
                    {c}
                  </li>
                ))}
              </ol>
            )}
          </>
        )}
      </div>
    </div>
  );
}

export function TopologyEditor({ domain }: { domain: Domain }) {
  const services = useEdgeData((s) => s.services);
  const [store] = useState(() => createEditorStore(domain, services));

  // A newer version on the edge (our own Apply, a rollback, another person) reloads the
  // canvas, but never over changes that haven't been applied yet.
  useEffect(() => {
    const st = store.getState();
    if (domain.raw && st.changes.length === 0 && domain.raw.updated_at !== st.domain.raw?.updated_at) st.reset(domain, services);
  }, [domain, services, store]);

  return (
    <EditorContext.Provider value={store}>
      <ReactFlowProvider>
        <div className="absolute inset-0 overflow-hidden">
          <Canvas />
          <ApplyBar />
          <Drawer />
        </div>
      </ReactFlowProvider>
    </EditorContext.Provider>
  );
}
