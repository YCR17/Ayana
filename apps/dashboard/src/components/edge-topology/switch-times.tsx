import { X } from "lucide-react";

import type { ApiNode } from "@/lib/api-types";

type Time = NonNullable<ApiNode["schedule"]>[number];

/** Times of day when the switch takes another exit by itself, then comes back. */
export function SwitchTimes({ node, exits, readOnly, onChange }: { node: ApiNode; exits: { id: string; name: string }[]; readOnly: boolean; onChange: (patch: Partial<ApiNode>, what: string) => void }) {
  const times = node.schedule ?? [];
  const tz = node.tz || Intl.DateTimeFormat().resolvedOptions().timeZone;
  const save = (next: Time[], what: string) => onChange({ schedule: next.length ? next : undefined, tz: next.length ? tz : undefined }, what);
  const set = (i: number, patch: Partial<Time>) => save(times.map((t, j) => (j === i ? { ...t, ...patch } : t)), "switch times");
  return (
    <div className="field">
      <label>Switch by itself {times.length > 0 && <span className="text-muted">({tz})</span>}</label>
      {times.map((t, i) => (
        <div key={i} className="flex items-center gap-2">
          <input aria-label="From" type="time" className="input" value={t.from} disabled={readOnly} onChange={(e) => e.target.value && set(i, { from: e.target.value })} />
          <span className="text-muted">–</span>
          <input aria-label="To" type="time" className="input" value={t.to} disabled={readOnly} onChange={(e) => e.target.value && set(i, { to: e.target.value })} />
          <select aria-label="Exit" className="input min-w-0 flex-1" value={t.exit} disabled={readOnly} onChange={(e) => set(i, { exit: e.target.value })}>
            {exits.map((x) => (
              <option key={x.id} value={x.id}>
                {x.name}
              </option>
            ))}
          </select>
          {!readOnly && (
            <button type="button" aria-label="Remove this time" className="grid size-7 shrink-0 place-items-center rounded-md text-muted hover:bg-err-soft hover:text-err" onClick={() => save(times.filter((_, j) => j !== i), "switch time removed")}>
              <X size={14} />
            </button>
          )}
        </div>
      ))}
      {!readOnly && exits.length > 1 && (
        <button type="button" className="btn btn--quiet btn--sm self-start" onClick={() => save([...times, { exit: exits.find((x) => x.id !== node.active)!.id, from: "01:00", to: "02:00" }], "switch time added")}>
          Add a time
        </button>
      )}
    </div>
  );
}
