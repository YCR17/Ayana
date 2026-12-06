"use client";

import { useCallback, useEffect, useState } from "react";
import { LogOut, Monitor, Smartphone } from "lucide-react";
import { api, apiEnabled, type ApiError } from "@/lib/api";

type Session = { id: string; created_at: string; last_seen: string; expires_at: string; user_agent: string; ip: string; current?: boolean };

/** "Chrome on Windows" from a user agent; enough to recognise a device. */
function device(ua: string): { word: string; phone: boolean } {
  const browser = /Edg\//.test(ua) ? "Edge" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : /curl|Go-http|python/i.test(ua) ? "A script" : "A browser";
  const os = /Android/.test(ua) ? "Android" : /iPhone|iPad/.test(ua) ? "iOS" : /Windows/.test(ua) ? "Windows" : /Mac OS/.test(ua) ? "macOS" : /Linux/.test(ua) ? "Linux" : "";
  return { word: os ? `${browser} on ${os}` : browser, phone: /Android|iPhone|iPad|Mobile/.test(ua) };
}

const ago = (iso: string) => {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 90) return "active now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(iso).toLocaleDateString([], { day: "numeric", month: "short" });
};

export function ProfileSessions() {
  const [list, setList] = useState<Session[]>(
    apiEnabled ? [] : [{ id: "this", created_at: new Date().toISOString(), last_seen: new Date().toISOString(), expires_at: "", user_agent: typeof navigator === "undefined" ? "" : navigator.userAgent, ip: "127.0.0.1", current: true }],
  );
  const [err, setErr] = useState<string | null>(null);
  const [ending, setEnding] = useState(false);

  const load = useCallback(() => {
    if (!apiEnabled) return;
    api
      .get<Session[]>("/v1/me/sessions")
      .then((s) => (setList(s), setErr(null)))
      .catch((e: ApiError) => setErr(e.message));
  }, []);
  useEffect(load, [load]);

  const end = (id: string) =>
    (apiEnabled ? api.del(`/v1/me/sessions/${id}`) : Promise.resolve())
      .then(() => (apiEnabled ? load() : setList((l) => l.filter((x) => x.id !== id))))
      .catch((e: ApiError) => setErr(e.message));

  const endOthers = () => {
    setEnding(true);
    return (apiEnabled ? api.post("/v1/me/sessions/end-others") : Promise.resolve())
      .then(() => (apiEnabled ? load() : setList((l) => l.filter((x) => x.current))))
      .catch((e: ApiError) => setErr(e.message))
      .finally(() => setEnding(false));
  };

  const others = list.filter((s) => !s.current).length;

  return (
    <section className="tile flex flex-col gap-4" aria-labelledby="sessions-h">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 id="sessions-h" className="text-[17px] font-medium">
            Where you’re signed in
          </h2>
          <p className="mt-1 text-[13.5px] text-muted">A sign-in lasts 14 days after it was last used.</p>
        </div>
        {others > 0 && (
          <button type="button" className="btn btn--secondary btn--sm" disabled={ending} aria-busy={ending} onClick={() => void endOthers()}>
            {ending ? null : <LogOut size={14} />} Sign out the other {others}
          </button>
        )}
      </div>
      {err && <p className="text-[13px] text-err">{err}</p>}
      <ul className="flex flex-col">
        {list.map((s) => {
          const d = device(s.user_agent);
          const Icon = d.phone ? Smartphone : Monitor;
          return (
            <li key={s.id} className="flex items-center gap-3 border-b border-line py-3 last:border-0">
              <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-surface text-ink-2">
                <Icon size={17} strokeWidth={1.6} />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate font-medium">
                  {d.word}
                  {s.current && <span className="ml-2 rounded-md bg-accent px-1.5 py-0.5 text-[11.5px] font-normal text-white">this one</span>}
                </span>
                <span className="block truncate text-[12.5px] text-muted">
                  {s.ip} · {ago(s.last_seen)}
                </span>
              </span>
              {!s.current && (
                <button type="button" className="btn btn--quiet btn--sm text-muted hover:text-err" onClick={() => void end(s.id)}>
                  Sign out
                </button>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
