export function cn(...parts: (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(" ");
}

export function fmtInt(n: number): string {
  return new Intl.NumberFormat("en-US").format(n);
}

export function fmtRps(n: number): string {
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  if (n >= 10) return String(Math.round(n));
  return String(Math.round(n * 10) / 10);
}

export function fmtMs(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)} s` : `${n} ms`;
}

export function fmtPct(n: number): string {
  return `${n.toFixed(n < 10 ? 1 : 0)}%`;
}

export type Tone = "ok" | "warn" | "err" | "neutral" | "accent";

export function statusTone(status: number): Tone {
  if (status >= 500) return "err";
  if (status >= 400) return "warn";
  if (status >= 300) return "neutral";
  return "ok";
}

export function errorTone(pct: number): Tone {
  if (pct >= 5) return "err";
  if (pct >= 2) return "warn";
  return "ok";
}
