"use client";

import { Fragment } from "react";
import { Cloud, Globe, Network, Users, Waypoints, type LucideIcon } from "lucide-react";
import type { AccessKind } from "@/lib/added-domains";
import { cn } from "@/lib/format";

const options: { value: AccessKind; label: string; hint: string; path: LucideIcon[] }[] = [
  { value: "tunnel", label: "Through a tunnel", hint: "cloudflared on this server", path: [Users, Cloud, Waypoints] },
  { value: "direct", label: "Straight from the internet", hint: "DNS points at this server", path: [Users, Globe, Waypoints] },
  { value: "local", label: "Only on this network", hint: "LAN, VPN or Docker", path: [Network, Waypoints] },
];

/**
 * The way visitors reach Ayana, drawn as the hops their request takes. It takes the card's
 * width and gives the dashed lines whatever room is left, so the last icon never sticks out.
 */
function Path({ icons, on }: { icons: LucideIcon[]; on: boolean }) {
  return (
    <span className="flex w-full min-w-0 items-center" aria-hidden>
      {icons.map((Icon, i) => (
        <Fragment key={i}>
          {i > 0 && <span className={cn("mx-1.5 h-px min-w-1 flex-1 border-t border-dashed", on ? "border-white/45" : "border-line-strong")} />}
          <span
            className={cn(
              "grid size-7 shrink-0 place-items-center rounded-lg",
              i === icons.length - 1 ? (on ? "bg-white text-ink" : "bg-ink text-white") : on ? "bg-white/12 text-white" : "bg-surface-2 text-ink-2",
            )}
          >
            <Icon size={14} strokeWidth={1.7} />
          </span>
        </Fragment>
      ))}
    </span>
  );
}

export function AccessPicker({ value, onChange }: { value: AccessKind; onChange: (v: AccessKind) => void }) {
  return (
    // As many cards in a row as fit at 160 px or more each; below that they stack.
    <div role="radiogroup" aria-label="How traffic reaches Ayana" className="grid grid-cols-[repeat(auto-fit,minmax(160px,1fr))] gap-2">
      {options.map((o) => {
        const on = value === o.value;
        return (
          <button
            key={o.value}
            type="button"
            role="radio"
            aria-checked={on}
            onClick={() => onChange(o.value)}
            className={cn(
              "flex min-w-0 flex-col gap-4 rounded-xl border p-4 text-left transition-[background-color,border-color,transform] duration-150 active:translate-y-px",
              on ? "border-ink bg-ink text-white" : "border-line-strong hover:-translate-y-px hover:border-ink/40",
            )}
          >
            <Path icons={o.path} on={on} />
            <span>
              <span className="block text-[14px] font-medium">{o.label}</span>
              <span className={cn("block text-[12.5px]", on ? "text-white/65" : "text-muted")}>{o.hint}</span>
            </span>
          </button>
        );
      })}
    </div>
  );
}
