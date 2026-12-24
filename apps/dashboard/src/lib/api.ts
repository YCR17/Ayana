/**
 * Control plane client. Built into the engine, the dashboard is served by the API itself, so it
 * calls the same address it was loaded from (VITE_API_URL unset in a build). In development
 * (pnpm dev) set VITE_API_URL to the engine's address (http://127.0.0.1:9090); leave it empty
 * and the dashboard runs on its built-in sample data.
 */

const configured: string = import.meta.env.VITE_API_URL ?? (import.meta.env.PROD ? "/" : "");

/** "" is this page's own address (the engine serves the dashboard); otherwise the engine's address. */
export const API_URL = configured.replace(/\/+$/, "");
// A master key from the environment, for kiosks and scripts; people sign in instead.
const ENV_TOKEN = import.meta.env.VITE_API_TOKEN ?? "";

export const apiEnabled = configured !== "";

/* The signed-in person's session token, set by lib/session.ts. */
let sessionToken = "";
let onSignedOut: (() => void) | null = null;

export function setApiToken(token: string) {
  sessionToken = token;
}

/** Called when the edge says the session is over (expired, signed out elsewhere). */
export function whenSignedOut(cb: () => void) {
  onSignedOut = cb;
}

const token = () => sessionToken || ENV_TOKEN;

export type Problem = { path: string; message: string };

export class ApiError extends Error {
  status: number;
  problems: Problem[];
  constructor(status: number, message: string, problems: Problem[] = []) {
    super(message);
    this.status = status;
    this.problems = problems;
  }
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(API_URL + path, {
      method,
      headers: {
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(token() ? { Authorization: `Bearer ${token()}` } : {}),
        "Ayana-Author": "dashboard",
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      cache: "no-store",
    });
  } catch {
    throw new ApiError(0, `Can't reach the edge at ${API_URL || window.location.origin}. Is ayana running?`);
  }
  if (res.status === 204) return undefined as T;
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && !path.startsWith("/v1/auth/")) onSignedOut?.();
  if (!res.ok) throw new ApiError(res.status, data.error ?? `Request failed (${res.status})`, data.problems ?? []);
  return data as T;
}

export const api = {
  get: <T>(path: string) => call<T>("GET", path),
  post: <T>(path: string, body?: unknown) => call<T>("POST", path, body ?? {}),
  put: <T>(path: string, body: unknown) => call<T>("PUT", path, body),
  del: (path: string) => call<void>("DELETE", path),
};

/** Sends a file as it is (the file manager's uploads). */
export async function sendFile(method: "PUT" | "POST", path: string, body: Blob): Promise<void> {
  const res = await fetch(API_URL + path, {
    method,
    headers: { ...(token() ? { Authorization: `Bearer ${token()}` } : {}), "Ayana-Author": "dashboard", "Content-Type": "application/octet-stream" },
    body,
  }).catch(() => {
    throw new ApiError(0, "The upload did not get through");
  });
  if (res.status === 401) onSignedOut?.();
  if (!res.ok) throw new ApiError(res.status, (await res.json().catch(() => ({}))).error ?? `Request failed (${res.status})`);
}

/** Fetches a file's bytes, signed in like any other call. */
export async function fetchFile(path: string): Promise<Blob> {
  const res = await fetch(API_URL + path, { headers: token() ? { Authorization: `Bearer ${token()}` } : {}, cache: "no-store" });
  if (res.status === 401) onSignedOut?.();
  if (!res.ok) throw new ApiError(res.status, (await res.json().catch(() => ({}))).error ?? `Request failed (${res.status})`);
  return res.blob();
}

export function wsUrl(path: string) {
  // A path like /edge-api resolves against this page, so it goes to the dashboard's own host.
  const u = new URL(API_URL + path, window.location.href);
  u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
  if (token()) u.searchParams.set("token", token());
  return u.toString();
}
