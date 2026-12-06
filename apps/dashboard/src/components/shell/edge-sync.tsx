"use client";

import { useEffect, useState } from "react";
import { X } from "lucide-react";
import { api, apiEnabled, API_URL } from "@/lib/api";
import type { ApiDiagnostics } from "@/lib/api-types";
import { useEdgeData } from "@/lib/edge-data";

/**
 * Keeps sites and services fresh while the dashboard is open, says so when the edge is down,
 * and warns when a tunnel hides the public address (Host: localhost), so Ayana can't tell
 * which site a visit is for.
 */
export function EdgeSync() {
  const refresh = useEdgeData((s) => s.refresh);
  const error = useEdgeData((s) => s.error);
  const [misrouted, setMisrouted] = useState<Record<string, number>>({});
  const [seen, setSeen] = useState(0);

  useEffect(() => {
    if (!apiEnabled) return;
    void refresh();
    const t = setInterval(() => void refresh(), 3000);
    return () => clearInterval(t);
  }, [refresh]);

  useEffect(() => {
    if (!apiEnabled) return;
    const pull = () =>
      api
        .get<ApiDiagnostics>("/v1/diagnostics")
        .then((d) => setMisrouted(d.misrouted_hosts ?? {}))
        .catch(() => {});
    void pull();
    const t = setInterval(pull, 15000);
    return () => clearInterval(t);
  }, []);

  if (!apiEnabled) return null;
  if (error)
    return (
      <div role="status" className="sticky top-[var(--topbar)] z-10 border-b border-err/30 bg-err-soft px-8 py-2.5 text-[13.5px] text-err">
        {error} Trying {API_URL || "the engine"} again every few seconds.
      </div>
    );

  const hosts = Object.entries(misrouted).sort((a, b) => b[1] - a[1]);
  const total = hosts.reduce((a, [, n]) => a + n, 0);
  // Dismissed until more of them arrive.
  if (total === 0 || total <= seen) return null;
  return (
    <div role="status" className="sticky top-[var(--topbar)] z-10 flex items-start gap-4 border-b border-warn/30 bg-[color-mix(in_oklab,var(--warn)_10%,var(--bg))] px-8 py-3 text-[13.5px]">
      <p className="min-w-0 flex-1">
        <span className="font-medium text-warn">
          {total} {total === 1 ? "visit" : "visits"} arrived through a tunnel as {hosts.map(([h]) => h).join(", ")}
        </span>
        <span className="block text-ink-2">
          Ayana can’t tell which site they were for. Remove <code className="rounded bg-surface px-1">httpHostHeader</code> from the tunnel’s ingress rule so the public address comes through.
        </span>
      </p>
      <button type="button" aria-label="Dismiss" onClick={() => setSeen(total)} className="btn btn--quiet -mt-1 size-8 px-0 text-muted">
        <X size={15} />
      </button>
    </div>
  );
}
