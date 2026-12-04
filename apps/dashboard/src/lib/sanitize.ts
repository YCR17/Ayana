import type { SanitizerRule } from "./types";

type Json = Record<string, unknown>;

function setPath(obj: Json, path: string, value: unknown) {
  const keys = path.split(".");
  let cur: Json = obj;
  keys.slice(0, -1).forEach((k) => {
    if (typeof cur[k] !== "object" || cur[k] === null) cur[k] = {};
    cur = cur[k] as Json;
  });
  cur[keys.at(-1)!] = value;
}

function deletePath(obj: Json, path: string) {
  const keys = path.split(".");
  let cur: Json | undefined = obj;
  for (const k of keys.slice(0, -1)) {
    cur = cur?.[k] as Json | undefined;
    if (!cur) return;
  }
  if (cur) delete cur[keys.at(-1)!];
}

/** Client-side preview of what the Go sanitizer (gjson/sjson) will emit. */
export function previewSanitize(raw: string, rule: SanitizerRule, rayId: string): string {
  if (rule.action === "rewrite") {
    return `<!doctype html>\n<title>Something went wrong</title>\n<p>We could not load this page. Reference ${rayId}.</p>`;
  }
  let body: Json;
  try {
    body = JSON.parse(raw);
  } catch {
    return "Body is not valid JSON, rule skipped.";
  }
  if (rule.action === "allowlist") {
    const out: Json = {};
    (rule.allow_keys ?? []).forEach((k) => {
      if (k === "ray_id") out[k] = rayId;
      else if (k in body) out[k] = body[k];
    });
    return JSON.stringify(out, null, 2);
  }
  (rule.operations ?? []).forEach((op) => {
    const value = op.value?.replace("{{request.ray_id}}", rayId);
    if (op.op === "delete") deletePath(body, op.path);
    else setPath(body, op.path, value);
  });
  return JSON.stringify(body, null, 2);
}
