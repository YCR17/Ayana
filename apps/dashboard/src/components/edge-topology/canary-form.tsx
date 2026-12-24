import { useCallback, useEffect, useState } from "react";

import { api } from "@/lib/api";
import type { ApiNode } from "@/lib/api-types";

type Patch = (patch: Partial<ApiNode>, what: string) => void;

interface CanaryInfo {
  percent: number;
  state: "running" | "done" | "rolled_back";
  reason?: string;
  requests: number;
  errors: number;
}

/** Where a saved canary stands, and starting it over. */
function CanaryStatus({ path }: { path: string }) {
  const [info, setInfo] = useState<CanaryInfo>();
  const load = useCallback(
    (post?: boolean) =>
      (post ? api.post<CanaryInfo>(path) : api.get<CanaryInfo>(path)).then(setInfo, () => setInfo(undefined)),
    [path],
  );
  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 3000);
    return () => clearInterval(t);
  }, [load]);
  if (!info) return null;
  return (
    <div className="flex items-center gap-3">
      <p className={info.state === "rolled_back" ? "flex-1 text-[13px] text-err" : "flex-1 text-[13px]"}>
        {info.state === "rolled_back" ? `Rolled back: ${info.reason}` : `${info.percent}% on the new version${info.state === "done" ? "" : ` · ${info.requests} tried, ${info.errors} failed`}`}
      </p>
      <button type="button" className="btn btn--quiet" onClick={() => void load(true)}>
        Start over
      </button>
    </div>
  );
}

/** A split that ramps its new version by itself. */
export function CanaryForm({ siteId, node, f, exits, readOnly, onChange }: { siteId?: string; node: ApiNode; f: string; exits: { id: string; name: string }[]; readOnly: boolean; onChange: Patch }) {
  const [minutes, setMinutes] = useState(String(node.canary_minutes || 10));
  const [errors, setErrors] = useState(String(node.canary_errors || 5));
  const [ms, setMs] = useState(String(node.canary_ms || ""));
  const whole = (v: string, fallback: number, max: number) => Math.max(0, Math.min(max, Math.round(Number(v)) || fallback));
  return (
    <>
      <div className="field">
        <label htmlFor={`${f}-cn`}>New version</label>
        <select id={`${f}-cn`} className="input" value={node.canary} disabled={readOnly} onChange={(e) => onChange({ canary: e.target.value }, "canary: new version")}>
          {exits.map((e) => (
            <option key={e.id} value={e.id}>
              {e.name}
            </option>
          ))}
        </select>
      </div>
      {siteId && siteId !== "loose" && <CanaryStatus path={`/v1/domains/${siteId}/steps/${node.id}/canary`} />}
      <div className="grid grid-cols-3 gap-2">
        <div className="field">
          <label htmlFor={`${f}-cm`}>Minutes a level</label>
          <input id={`${f}-cm`} className="input" type="number" min={1} value={minutes} readOnly={readOnly} onChange={(e) => setMinutes(e.target.value)} onBlur={() => onChange({ canary_minutes: whole(minutes, 10, 1440) }, `canary ${minutes} min a level`)} />
        </div>
        <div className="field">
          <label htmlFor={`${f}-ce`}>Errors, %</label>
          <input id={`${f}-ce`} className="input" type="number" min={1} max={100} value={errors} readOnly={readOnly} onChange={(e) => setErrors(e.target.value)} onBlur={() => onChange({ canary_errors: whole(errors, 5, 100) }, `canary back above ${errors}% errors`)} />
        </div>
        <div className="field">
          <label htmlFor={`${f}-cl`}>Slower than, ms</label>
          <input id={`${f}-cl`} className="input" type="number" min={0} placeholder="off" value={ms} readOnly={readOnly} onChange={(e) => setMs(e.target.value)} onBlur={() => onChange({ canary_ms: whole(ms, 0, 600000) || undefined }, ms ? `canary back above ${ms} ms` : "canary ignores speed")} />
        </div>
      </div>
      <p className="text-[12.5px] text-muted">5%, 25%, 50%, then everyone. It goes back to nothing when the new version passes either limit. A restart of Ayana starts it again from 5%.</p>
    </>
  );
}
