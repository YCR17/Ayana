"use client";

import { useState } from "react";
import { X } from "lucide-react";
import { cn } from "@/lib/format";
import { Switch } from "./switch";

/** A titled group inside a drawer or a page form. */
export function Group({ title, hint, children }: { title: string; hint?: string; children: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-4 border-t border-line pt-6 first:border-0 first:pt-0">
      <div>
        <h3 className="text-[15px] font-medium">{title}</h3>
        {hint && <p className="mt-1 text-[13px] text-muted">{hint}</p>}
      </div>
      {children}
    </section>
  );
}

export function ToggleRow({ label, hint, checked, onChange }: { label: string; hint?: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <div className="flex items-start justify-between gap-4">
      <div>
        <p className="font-medium">{label}</p>
        {hint && <p className="mt-0.5 text-[13px] text-muted">{hint}</p>}
      </div>
      <span className="pt-0.5">
        <Switch checked={checked} label={label} onChange={onChange} />
      </span>
    </div>
  );
}

/** Pick one of a few options, shown as buttons. */
export function Choice<T extends string | number>({
  label,
  value,
  options,
  onChange,
}: {
  label?: string;
  value: T;
  options: { value: T; label: string; hint?: string }[];
  onChange: (v: T) => void;
}) {
  return (
    <div className="field">
      {label && <span className="field-label">{label}</span>}
      <div className="grid gap-2" style={{ gridTemplateColumns: `repeat(${Math.min(options.length, 4)}, minmax(0, 1fr))` }}>
        {options.map((o) => (
          <button
            key={String(o.value)}
            type="button"
            aria-pressed={value === o.value}
            onClick={() => onChange(o.value)}
            className={cn(
              "rounded-lg border px-3 py-2 text-left text-[13.5px] transition-colors duration-150",
              value === o.value ? "border-ink bg-ink text-white" : "border-line-strong hover:border-ink/40",
            )}
          >
            <span className="block font-medium">{o.label}</span>
            {o.hint && <span className={cn("block text-[12px]", value === o.value ? "text-white/70" : "text-muted")}>{o.hint}</span>}
          </button>
        ))}
      </div>
    </div>
  );
}

/** Type a value and press Enter; values show as removable chips. */
export function ChipInput({
  id,
  label,
  values,
  onChange,
  placeholder,
  suggestions,
  normalize = (v) => v.trim(),
  validate,
}: {
  id: string;
  label: string;
  values: string[];
  onChange: (v: string[]) => void;
  placeholder?: string;
  suggestions?: string[];
  normalize?: (v: string) => string;
  validate?: (v: string) => string | null;
}) {
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const add = (raw: string) => {
    const v = normalize(raw);
    if (!v) return;
    const problem = validate?.(v);
    if (problem) return setError(problem);
    if (!values.includes(v)) onChange([...values, v]);
    setDraft("");
    setError(null);
  };
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <div className="flex min-h-[40px] flex-wrap items-center gap-1.5 rounded-[var(--r-sm)] border border-line-strong px-2 py-1.5 focus-within:border-accent focus-within:shadow-[0_0_0_3px_var(--accent-soft)]">
        {values.map((v) => (
          <span key={v} className="flex h-7 items-center gap-1 rounded-md bg-surface-2 pr-1 pl-2.5 text-[13px]">
            {v}
            <button type="button" aria-label={`Remove ${v}`} onClick={() => onChange(values.filter((x) => x !== v))} className="grid size-5 place-items-center rounded text-muted hover:bg-bg hover:text-ink">
              <X size={12} />
            </button>
          </span>
        ))}
        <input
          id={id}
          value={draft}
          placeholder={values.length ? "" : placeholder}
          aria-invalid={!!error}
          onChange={(e) => {
            setDraft(e.target.value);
            setError(null);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === ",") {
              e.preventDefault();
              add(draft);
            } else if (e.key === "Backspace" && !draft && values.length) onChange(values.slice(0, -1));
          }}
          onBlur={() => draft && add(draft)}
          className="h-7 min-w-[90px] flex-1 bg-transparent px-1 outline-none placeholder:text-faint"
        />
      </div>
      {error && <p className="text-[13px] text-err">{error}</p>}
      {suggestions && (
        <div className="flex flex-wrap gap-1.5">
          {suggestions
            .filter((s) => !values.includes(s))
            .map((s) => (
              <button key={s} type="button" onClick={() => add(s)} className="h-7 rounded-md border border-dashed border-line-strong px-2.5 text-[12.5px] text-muted transition-colors hover:border-ink hover:text-ink">
                + {s}
              </button>
            ))}
        </div>
      )}
    </div>
  );
}
