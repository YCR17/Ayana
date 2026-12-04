"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Download, MoreHorizontal, Trash2 } from "lucide-react";
import { api, apiEnabled, type ApiError } from "@/lib/api";
import { useEdgeData } from "@/lib/edge-data";
import { downloadText } from "@/lib/download";
import { Drawer } from "@/components/ui/drawer";
import { useCurrentDomain } from "./domain-frame";

/** Domain-level actions: export its config as code, or remove it from the edge. */
export function DomainMenu() {
  const d = useCurrentDomain();
  const [open, setOpen] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [typed, setTyped] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const router = useRouter();

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [open]);

  const exportJson = () => {
    const doc = d.raw ?? (({ stats, waf_blocked_24h, ...rest }) => (void stats, void waf_blocked_24h, rest))(d);
    downloadText(`${d.host}.json`, JSON.stringify(doc, null, 2));
    setOpen(false);
  };

  const remove = async () => {
    setErr(null);
    if (apiEnabled) {
      try {
        await api.del(`/v1/domains/${d.id}`);
        await useEdgeData.getState().refresh();
      } catch (e) {
        setErr((e as ApiError).message);
        return;
      }
    }
    setConfirm(false);
    router.push("/sites");
  };

  return (
    <div ref={ref} className="relative">
      <button type="button" aria-label="Site actions" aria-expanded={open} onClick={() => setOpen((o) => !o)} className="btn btn--quiet size-10 px-0">
        <MoreHorizontal size={18} />
      </button>
      {open && (
        <div className="absolute top-full left-0 z-30 mt-2 w-56 rounded-xl border border-line bg-bg p-1.5 shadow-[0_20px_48px_rgba(17,17,17,0.12)]">
          <button type="button" onClick={exportJson} className="flex h-10 w-full items-center gap-2.5 rounded-lg px-3 text-left transition-colors hover:bg-surface">
            <Download size={16} className="text-muted" /> Export config
          </button>
          <button
            type="button"
            onClick={() => {
              setOpen(false);
              setConfirm(true);
            }}
            className="flex h-10 w-full items-center gap-2.5 rounded-lg px-3 text-left text-err transition-colors hover:bg-err-soft"
          >
            <Trash2 size={16} /> Remove site
          </button>
        </div>
      )}

      <Drawer
        open={confirm}
        onClose={() => setConfirm(false)}
        title={`Remove ${d.host}?`}
        sub="Its routes, rules and history are deleted. Visitors get no answer from this edge."
        footer={
          <div className="flex flex-col gap-2">
            <button type="button" className="btn btn--danger self-start" disabled={typed !== d.host} onClick={() => void remove()}>
              Remove for good
            </button>
            {err && <p className="text-[13px] text-err">{err}</p>}
          </div>
        }
      >
        <div className="field">
          <label htmlFor="confirm-host">Type {d.host} to confirm</label>
          <input id="confirm-host" className="input" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" />
        </div>
      </Drawer>
    </div>
  );
}
