"use client";

import { cn } from "@/lib/format";

export function Switch({
  checked,
  onChange,
  label,
  disabled,
}: {
  checked: boolean;
  onChange?: (next: boolean) => void;
  label: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={(e) => {
        e.stopPropagation();
        onChange?.(!checked);
      }}
      className={cn(
        "relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors duration-150",
        checked ? "border-ink bg-ink" : "border-line-strong bg-surface-2",
        disabled && "cursor-not-allowed opacity-50",
      )}
    >
      <span
        aria-hidden
        className={cn(
          "absolute left-[2px] size-[14px] rounded-full bg-white shadow-[0_0_0_1px_rgba(0,0,0,0.08)] transition-transform duration-[180ms] ease-[cubic-bezier(.2,.8,.2,1)]",
          checked && "translate-x-4",
        )}
      />
    </button>
  );
}
