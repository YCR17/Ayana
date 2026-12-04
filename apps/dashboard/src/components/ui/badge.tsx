import { cn, type Tone } from "@/lib/format";

/** Status is shown by colouring the thing itself, only when something is wrong. */
export const toneText: Record<Tone, string> = {
  ok: "",
  warn: "text-warn",
  err: "text-err",
  accent: "text-accent",
  neutral: "",
};

export function healthTone(h: string): Tone {
  return h === "healthy" ? "ok" : h === "down" ? "err" : "warn";
}

export function Badge({ tone = "neutral", children, className }: { tone?: Tone; children: React.ReactNode; className?: string }) {
  return <span className={cn("text-[13px] font-medium whitespace-nowrap", toneText[tone] || "text-muted", className)}>{children}</span>;
}
