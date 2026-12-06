"use client";

import { useMemo, useState } from "react";
import { Plus, X } from "lucide-react";
import type { Domain, SanitizerOperation, SanitizerRule } from "@/lib/types";
import { api, apiEnabled, type ApiError } from "@/lib/api";
import { useEdgeData } from "@/lib/edge-data";
import { previewSanitize } from "@/lib/sanitize";
import { cn } from "@/lib/format";

const SAMPLE = `{
  "message": "pq: duplicate key value violates unique constraint \\"orders_pkey\\"",
  "stack_trace": "at OrderRepo.insert (/srv/app/repo/order.ts:88)",
  "db_host": "10.0.4.12",
  "status": 500,
  "error_code": "ORDER_CONFLICT"
}`;

const actionLabel: Record<SanitizerRule["action"], string> = {
  mutate_json: "Edit fields",
  allowlist: "Keep only some fields",
  rewrite: "Replace with a page",
};

const opLabel: Record<SanitizerOperation["op"], string> = { replace: "Replace", delete: "Remove", inject: "Add" };

export function SanitizerEditor({ domain }: { domain: Domain }) {
  const initial = domain.response_sanitizer;
  const host = domain.host;
  const [rules, setRules] = useState(initial);
  const [activeId, setActiveId] = useState(initial[0]?.id);
  const [sample, setSample] = useState(SAMPLE);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [saveErr, setSaveErr] = useState<string | null>(null);

  // Saves the rules as the domain's next version. Rules only run while "Clean errors" is on.
  const save = async () => {
    setSaveErr(null);
    setSaved(false);
    if (!(apiEnabled && domain.raw)) {
      setSaved(true);
      return;
    }
    setBusy(true);
    try {
      const raw = domain.raw;
      const cfg = { ...raw, response_sanitizer: rules, pipeline: { ...raw.pipeline, sanitizer: { ...raw.pipeline.sanitizer, enabled: raw.pipeline.sanitizer.enabled || rules.length > 0 } } };
      await api.put(`/v1/domains/${raw.id}`, { config: cfg, summary: `Error rules: ${rules.length}` });
      await useEdgeData.getState().refresh();
      setSaved(true);
    } catch (e) {
      const err = e as ApiError;
      setSaveErr(err.problems?.length ? err.problems.map((p) => p.message).join(" · ") : err.message);
    } finally {
      setBusy(false);
    }
  };
  const rule = rules.find((r) => r.id === activeId);
  const preview = useMemo(() => (rule ? previewSanitize(sample, rule, "8f2c1a07d4e9b3c6") : ""), [rule, sample]);
  // When the rule leaves this sample as it was, say so: otherwise the preview looks broken.
  const unchanged = useMemo(() => {
    try {
      return !!rule && JSON.stringify(JSON.parse(sample), null, 2) === preview;
    } catch {
      return false;
    }
  }, [rule, sample, preview]);

  const patch = (p: Partial<SanitizerRule>) => {
    setSaved(false);
    setRules((rs) => rs.map((r) => (r.id === activeId ? { ...r, ...p } : r)));
  };
  const patchOp = (i: number, p: Partial<SanitizerOperation>) => patch({ operations: rule!.operations!.map((o, j) => (j === i ? { ...o, ...p } : o)) });

  const addRule = () => {
    const r: SanitizerRule = { id: `san_${Date.now()}`, match_status: [500], match_content_type: "application/json", action: "mutate_json", operations: [{ op: "delete", path: "stack_trace" }] };
    setRules((rs) => [...rs, r]);
    setActiveId(r.id);
  };

  return (
    <div className="page">
      {/* rules as tabs */}
      <div className="flex flex-wrap items-center gap-x-6 gap-y-3 border-b border-line-strong">
        {rules.map((r) => (
          <button
            key={r.id}
            type="button"
            onClick={() => setActiveId(r.id)}
            aria-pressed={r.id === activeId}
            className={cn(
              "relative pb-3 text-[14px] transition-colors duration-150",
              r.id === activeId ? "font-medium text-ink" : "text-muted hover:text-ink",
            )}
          >
            On {r.match_status.join(", ")}
            <span aria-hidden className={cn("absolute inset-x-0 -bottom-px h-0.5 bg-ink transition-transform duration-200 origin-left", r.id === activeId ? "scale-x-100" : "scale-x-0")} />
          </button>
        ))}
        <button type="button" onClick={addRule} className="mb-3 flex items-center gap-1.5 text-[14px] text-muted transition-colors hover:text-ink">
          <Plus size={15} /> Rule
        </button>
      </div>

      {!rule ? (
        <p className="py-16 text-muted">Errors from {host} reach visitors untouched.</p>
      ) : (
        <div className="flex flex-col gap-12 pt-10">
          <div className="grid gap-5 sm:grid-cols-3">
            <div className="field">
              <label htmlFor="r-status">When the status is</label>
              <input
                id="r-status"
                key={rule.id + "s"}
                className="input"
                defaultValue={rule.match_status.join(", ")}
                onBlur={(e) => patch({ match_status: e.target.value.split(",").map((x) => Number(x.trim())).filter(Boolean) })}
              />
            </div>
            <div className="field">
              <label htmlFor="r-ct">And the body is</label>
              <select id="r-ct" className="input" value={rule.match_content_type} onChange={(e) => patch({ match_content_type: e.target.value })}>
                <option value="application/json">JSON</option>
                <option value="text/html">HTML</option>
                <option value="text/plain">Text</option>
              </select>
            </div>
            <div className="field">
              <label htmlFor="r-action">Then</label>
              <select
                id="r-action"
                className="input"
                value={rule.action}
                onChange={(e) => {
                  const action = e.target.value as SanitizerRule["action"];
                  patch({
                    action,
                    operations: action === "mutate_json" ? (rule.operations ?? [{ op: "delete", path: "stack_trace" }]) : rule.operations,
                    allow_keys: action === "allowlist" ? (rule.allow_keys ?? ["status", "error_code", "ray_id"]) : rule.allow_keys,
                  });
                }}
              >
                {Object.entries(actionLabel).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {rule.action === "mutate_json" && (
            <ol className="flex flex-col gap-2">
              {(rule.operations ?? []).map((op, i) => (
                <li key={i} className="grid grid-cols-[110px_1fr_36px] gap-2 sm:grid-cols-[120px_1fr_1.3fr_36px]">
                  <select aria-label={`Step ${i + 1}`} className="input" value={op.op} onChange={(e) => patchOp(i, { op: e.target.value as SanitizerOperation["op"] })}>
                    {Object.entries(opLabel).map(([k, v]) => (
                      <option key={k} value={k}>
                        {v}
                      </option>
                    ))}
                  </select>
                  <input aria-label={`Field ${i + 1}`} className="input" value={op.path} onChange={(e) => patchOp(i, { path: e.target.value })} />
                  <input
                    aria-label={`Value ${i + 1}`}
                    className={cn("input col-span-2 row-start-2 sm:col-span-1 sm:row-start-auto", op.op === "delete" && "hidden sm:block sm:invisible")}
                    value={op.value ?? ""}
                    placeholder="New value"
                    onChange={(e) => patchOp(i, { value: e.target.value })}
                  />
                  <button type="button" aria-label={`Remove step ${i + 1}`} className="btn btn--quiet size-9 px-0" onClick={() => patch({ operations: rule.operations!.filter((_, j) => j !== i) })}>
                    <X size={15} />
                  </button>
                </li>
              ))}
              <li>
                <button
                  type="button"
                  className="flex items-center gap-1.5 pt-2 text-[14px] text-muted transition-colors hover:text-ink"
                  onClick={() => patch({ operations: [...(rule.operations ?? []), { op: "inject", path: "ray_id", value: "{{request.ray_id}}" }] })}
                >
                  <Plus size={15} /> Step
                </button>
              </li>
            </ol>
          )}

          {rule.action === "allowlist" && (
            <div className="field max-w-[520px]">
              <label htmlFor="r-allow">Fields to keep</label>
              <input
                id="r-allow"
                key={rule.id + "a"}
                className="input"
                defaultValue={(rule.allow_keys ?? []).join(", ")}
                onBlur={(e) => patch({ allow_keys: e.target.value.split(",").map((x) => x.trim()).filter(Boolean) })}
              />
            </div>
          )}

          <div className="grid gap-10 lg:grid-cols-2">
            <div className="flex flex-col gap-3">
              <label htmlFor="sample" className="label">
                Your backend sends
              </label>
              <textarea
                id="sample"
                value={sample}
                onChange={(e) => setSample(e.target.value)}
                spellCheck={false}
                rows={8}
                className="code code--err resize-none bg-transparent focus:outline-none"
              />
            </div>
            <div className="flex flex-col gap-3">
              <span className="label">Visitors see</span>
              <pre className="code code--ok">{preview}</pre>
              {unchanged && (
                <p className="text-[13px] text-warn">
                  This rule changes nothing in this sample. Paste a body your backend really sends on {rule.match_status.join(", ")}, or check the field names.
                </p>
              )}
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button type="button" className="btn btn--primary" disabled={busy} aria-busy={busy} onClick={() => void save()}>
              {busy ? "Saving…" : "Save"}
            </button>
            {saveErr && <span className="text-[13.5px] text-err">{saveErr}</span>}
            <button type="button" className="btn btn--quiet" onClick={() => (setRules(initial), setSaved(false))}>
              Discard
            </button>
            {saved && <span className="text-[13.5px] text-ok">Saved. Applies to the next {rule.match_status.join(", ")} response from {host}.</span>}
          </div>
        </div>
      )}
    </div>
  );
}
