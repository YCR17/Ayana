import { domains } from "./mock";

export function downloadText(name: string, text: string, type = "application/json") {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = Object.assign(document.createElement("a"), { href: url, download: name });
  a.click();
  URL.revokeObjectURL(url);
}

/** The whole edge's config, without live telemetry. */
export function configSnapshot() {
  return domains.map(({ stats, waf_blocked_24h, ...config }) => {
    void stats;
    void waf_blocked_24h;
    return config;
  });
}

/** Minimal YAML for plain config objects (strings, numbers, booleans, arrays, objects). */
export function toYaml(value: unknown, indent = 0): string {
  const pad = "  ".repeat(indent);
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    return value
      .map((v) => {
        const inner = toYaml(v, indent + 1);
        return typeof v === "object" && v !== null ? `${pad}- ${inner.trimStart()}` : `${pad}- ${inner}`;
      })
      .join("\n");
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value).filter(([, v]) => v !== undefined);
    if (entries.length === 0) return "{}";
    return entries
      .map(([k, v]) => {
        if (v && typeof v === "object" && (!Array.isArray(v) || v.length)) return `${pad}${k}:\n${toYaml(v, indent + 1)}`;
        return `${pad}${k}: ${toYaml(v, indent + 1)}`;
      })
      .join("\n");
  }
  if (typeof value === "string") return /^[\w./:@-]+$/.test(value) ? value : JSON.stringify(value);
  return String(value);
}
