"use client";

import { useState } from "react";
import { Check } from "lucide-react";
import { cn } from "@/lib/format";

/** One settings group: a title, an optional hint, and a Save button when it has one. */
export function Card({ id, title, hint, children, onSave }: { id: string; title: string; hint?: string; children: React.ReactNode; onSave?: () => void | Promise<void> }) {
  const [saved, setSaved] = useState(false);
  return (
    <section id={id} aria-labelledby={`${id}-h`} className="tile">
      <div className="mb-6 flex flex-wrap items-start justify-between gap-4">
        <div>
          <h2 id={`${id}-h`} className="text-[17px] font-medium">
            {title}
          </h2>
          {hint && <p className="mt-1 text-[13.5px] text-muted">{hint}</p>}
        </div>
        {onSave && (
          <button
            type="button"
            className="btn btn--primary btn--sm"
            onClick={async () => {
              await onSave();
              setSaved(true);
              setTimeout(() => setSaved(false), 2000);
            }}
          >
            {saved ? <Check size={14} /> : null} {saved ? "Saved" : "Save"}
          </button>
        )}
      </div>
      <div className="flex flex-col gap-5">{children}</div>
    </section>
  );
}

export type Fact = { label: string; value: React.ReactNode; flag?: string };

/** What the edge runs with, read from it. `flag` names the start-up option that changes it. */
export function Facts({ rows, cols = 2 }: { rows: Fact[]; cols?: 2 | 3 }) {
  return (
    <dl className={cn("grid gap-x-8 gap-y-5 text-[13.5px]", cols === 3 ? "sm:grid-cols-3" : "sm:grid-cols-2")}>
      {rows.map((r) => (
        <div key={r.label} className="min-w-0">
          <dt className="text-muted">{r.label}</dt>
          <dd className="mt-0.5 font-medium break-words">{r.value}</dd>
          {r.flag && <dd className="mt-0.5 font-mono text-[11.5px] text-faint">{r.flag}</dd>}
        </div>
      ))}
    </dl>
  );
}

/** The one line under a group of facts: where they come from and how to change them. */
export function FromEngine({ live, children }: { live: boolean; children?: React.ReactNode }) {
  return (
    <p className="text-[13px] text-muted">
      {live ? (children ?? "Read from the running edge. Change these with the start-up options shown, then restart ayana.") : "Sample values: this dashboard is not connected to an edge."}
    </p>
  );
}

/** Loading and failure, for pages that read /v1/system. */
export function SystemGate({ error, ready, children }: { error: string | null; ready: boolean; children: React.ReactNode }) {
  if (error) return <p className="text-[13.5px] text-err">{error}</p>;
  if (!ready) return <p className="text-[13.5px] text-muted">Reading the edge…</p>;
  return <>{children}</>;
}

export function Field({ id, label, ...rest }: { id: string; label: string } & React.InputHTMLAttributes<HTMLInputElement>) {
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <input id={id} className="input bg-bg" {...rest} />
    </div>
  );
}
