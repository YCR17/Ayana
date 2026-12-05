/**
 * Control plane client. Set NEXT_PUBLIC_API_URL to talk to the Go engine; leave it empty and
 * the dashboard runs on its built-in sample data. It is either the API's own address
 * (http://127.0.0.1:9090 in development) or a path on this dashboard, "/edge-api", which the
 * dashboard's server forwards to the engine (AYANA_API_INTERNAL, next.config.ts): what the
 * Docker image does, so browsers never need to reach the engine themselves.
 */

export const API_URL = (process.env.NEXT_PUBLIC_API_URL ?? "").replace(/\/$/, "");
// A master key from the environment, for kiosks and scripts; people sign in instead.
const ENV_TOKEN = process.env.NEXT_PUBLIC_API_TOKEN ?? "";

export const apiEnabled = API_URL !== "";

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
    throw new ApiError(0, `Can't reach the edge at ${API_URL}. Is ayana running?`);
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

export function wsUrl(path: string) {
  // A path like /edge-api resolves against this page, so it goes to the dashboard's own host.
  const u = new URL(API_URL + path, window.location.href);
  u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
  if (token()) u.searchParams.set("token", token());
  return u.toString();
}
