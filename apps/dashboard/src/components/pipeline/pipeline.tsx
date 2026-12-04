"use client";

import { ChevronRight } from "lucide-react";
import type { PipelineConfig, PipelineSlotId } from "@/lib/types";
import { cn } from "@/lib/format";
import { Switch } from "@/components/ui/switch";
import { useEditor } from "@/components/topology/store";

export const slotNames: Record<PipelineSlotId | "tls", string> = {
  tls: "HTTPS certificate",
  rate_limit: "Rate limit",
  geo_ip: "Country and IP block",
  waf: "Firewall",
  auth: "Login wall",
  cache: "Edge cache",
  sanitizer: "Hide error details",
};

function summary(id: PipelineSlotId | "tls", p: PipelineConfig): string {
  switch (id) {
    case "tls":
      return "Always on";
    case "rate_limit":
      return `${p.rate_limit.rps} requests a second`;
    case "geo_ip":
      return `${p.geo_ip.block_countries.length + p.geo_ip.block_asn.length} rules`;
    case "waf":
      return p.waf.mode === "prevention" ? "Blocking attacks" : "Watching only";
    case "auth":
      return p.auth.kind ? { basic: "Password", api_key: "API key", jwt: "JWT" }[p.auth.kind] : "Open";
    case "cache":
      return `${p.cache.ttl_s} s`;
    case "sanitizer":
      return `${p.sanitizer.rules} rules`;
  }
}

const order: (PipelineSlotId | "tls")[] = ["tls", "rate_limit", "geo_ip", "waf", "auth", "cache", "sanitizer"];

/** The edge checks every request passes, in their fixed order. */
export function EdgeChecks() {
  const pipeline = useEditor((s) => s.pipeline);
  const select = useEditor((s) => s.select);
  const setSlot = useEditor((s) => s.setSlot);

  return (
    <ol className="flex flex-col">
      {order.map((id, i) => {
        const fixed = id === "tls";
        const on = fixed ? true : pipeline[id].enabled;
        return (
          <li key={id} className="border-b border-line last:border-0">
            <div className="flex items-center gap-3 py-3">
              <span className={cn("num w-4 text-[13px]", on ? "text-ink" : "text-faint")}>{i + 1}</span>
              <button
                type="button"
                onClick={() => select({ type: "slot", id })}
                className="group flex min-w-0 flex-1 items-center gap-2 text-left"
              >
                <span className="min-w-0 flex-1">
                  <span className={cn("block font-medium", !on && "text-muted")}>{slotNames[id]}</span>
                  <span className="block text-[13px] text-muted">{on ? summary(id, pipeline) : "Off"}</span>
                </span>
                <ChevronRight size={15} className="text-faint transition-transform duration-150 group-hover:translate-x-0.5 group-hover:text-ink" />
              </button>
              {!fixed && (
                <Switch
                  checked={on}
                  label={`${slotNames[id]} ${on ? "on" : "off"}`}
                  onChange={(v) => setSlot(id as keyof PipelineConfig, { enabled: v }, `${slotNames[id]} ${v ? "on" : "off"}`)}
                />
              )}
            </div>
          </li>
        );
      })}
    </ol>
  );
}
