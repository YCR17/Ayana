"use client";

import { Pause, Play } from "lucide-react";
import { cn } from "@/lib/format";

/** Icon-only pause for the one looping motion on a screen (traffic particles, live stream). */
export function MotionToggle({ running, onToggle, className }: { running: boolean; onToggle: () => void; className?: string }) {
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-pressed={!running}
      aria-label={running ? "Pause live traffic" : "Resume live traffic"}
      title={running ? "Pause" : "Resume"}
      className={cn("btn btn--quiet size-9 px-0 text-muted", className)}
    >
      {running ? <Pause size={15} /> : <Play size={15} />}
    </button>
  );
}
