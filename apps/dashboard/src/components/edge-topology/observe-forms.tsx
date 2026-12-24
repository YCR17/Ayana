import { useCallback, useEffect, useState } from "react";

import { api } from "@/lib/api";
import type { ApiNode } from "@/lib/api-types";

type Patch = (patch: Partial<ApiNode>, what: string) => void;

interface TapEntry {
  at: string;
  ray: string;
  method: string;
  url: string;
  headers: Record<string, string[]>;
  body?: string;
  status: number;
  response_headers: Record<string, string[]>;
  response_body?: string;
}

const lines = (h: Record<string, string[]>) =>
  Object.entries(h)
    .flatMap(([k, vs]) => vs.map((v) => `${k}: ${v}`))
    .join("\n");

const isSaved = (siteId: string | undefined): siteId is string => !!siteId && siteId !== "loose";

/** A tap: record what passes for a few minutes and look through it. */
export function TapForm({ siteId, node }: { siteId?: string; node: ApiNode }) {
  const [tap, setTap] = useState<{ until?: string; entries: TapEntry[]; recording: boolean }>({ entries: [], recording: false });
  const { until, entries, recording } = tap;
  const [minutes, setMinutes] = useState(5);
  const [err, setErr] = useState("");
  const path = isSaved(siteId) ?`/v1/domains/${siteId}/steps/${node.id}/tap` : "";

  const load = useCallback(
    () =>
      path
        ? api.get<{ until?: string; entries: TapEntry[] }>(path).then(
            (r) => {
              setTap({ ...r, recording: !!r.until && new Date(r.until).getTime() > Date.now() });
              setErr("");
            },
            (e: Error) => setErr(e.message),
          )
        : Promise.resolve(),
    [path],
  );

  useEffect(() => {
    void load();
    if (!recording) return;
    const t = setInterval(() => void load(), 2000);
    return () => clearInterval(t);
  }, [load, recording]);

  const run = async (what: () => Promise<unknown>) => {
    try {
      await what();
      await load();
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        {recording ? (
          <span className="text-[13px]">Recording until {new Date(until!).toLocaleTimeString()}</span>
        ) : (
          <>
            <select aria-label="How long" className="input w-auto" value={minutes} onChange={(e) => setMinutes(Number(e.target.value))}>
              <option value={2}>2 min</option>
              <option value={5}>5 min</option>
              <option value={30}>30 min</option>
            </select>
            <button type="button" className="btn btn--secondary" disabled={!path} onClick={() => run(() => api.post(path, { minutes }))}>
              Record
            </button>
          </>
        )}
        {until && (
          <button type="button" className="btn btn--quiet" onClick={() => run(() => api.del(path))}>
            {recording ? "Stop and forget" : "Forget"}
          </button>
        )}
      </div>
      {err && <p className="text-[12.5px] text-err">{err}</p>}
      {entries.length > 0 && (
        <ul className="divide-y divide-line">
          {entries.map((e) => (
            <li key={e.ray}>
              <details>
                <summary className="flex cursor-pointer items-baseline gap-2 py-2 text-[13px]">
                  <span className="shrink-0 font-medium">{e.method}</span>
                  <span className="min-w-0 flex-1 truncate">{e.url}</span>
                  <span className={e.status >= 500 ? "shrink-0 text-err" : "shrink-0 text-muted"}>{e.status}</span>
                </summary>
                <pre className="max-h-72 overflow-auto pb-3 font-mono text-[11.5px] whitespace-pre-wrap break-all">
                  {[lines(e.headers), e.body, `— answer ${e.status} —`, lines(e.response_headers), e.response_body].filter(Boolean).join("\n\n")}
                </pre>
              </details>
            </li>
          ))}
        </ul>
      )}
      <p className="text-[12.5px] text-muted">{path ? "Passwords, tokens and cookies are masked. Kept in memory only, the last 100." : "Save first; then recording can be started here."}</p>
    </>
  );
}

/** An alert: where to say that answers go wrong. */
export function AlertForm({ siteId, node, f, readOnly, onChange }: { siteId?: string; node: ApiNode; f: string; readOnly: boolean; onChange: Patch }) {
  const via = node.alert_via ?? "webhook";
  const [address, setAddress] = useState(node.address ?? "");
  const [token, setToken] = useState("");
  const [chat, setChat] = useState(node.chat_id ?? "");
  const [percent, setPercent] = useState(String(node.error_percent || 20));
  const [said, setSaid] = useState("");
  const test = async () => {
    setSaid("Sending…");
    try {
      await api.post(`/v1/domains/${siteId}/steps/${node.id}/alert-test`, {});
      setSaid("Sent.");
    } catch (e) {
      setSaid((e as Error).message);
    }
  };
  return (
    <>
      <div className="field">
        <label htmlFor={`${f}-av`}>Send to</label>
        <select id={`${f}-av`} className="input" value={via} disabled={readOnly} onChange={(e) => onChange({ alert_via: e.target.value as ApiNode["alert_via"] }, `alert to ${e.target.value}`)}>
          <option value="webhook">Webhook</option>
          <option value="discord">Discord</option>
          <option value="telegram">Telegram</option>
        </select>
      </div>
      {via === "telegram" ? (
        <>
          <div className="field">
            <label htmlFor={`${f}-tk`}>{node.has_secret || node.secret ? "Bot token (empty: keep it)" : "Bot token"}</label>
            <input id={`${f}-tk`} className="input" type="password" autoComplete="off" value={token} readOnly={readOnly} onChange={(e) => setToken(e.target.value)} onBlur={() => token.trim() && onChange({ secret: token.trim() }, "bot token")} />
          </div>
          <div className="field">
            <label htmlFor={`${f}-ci`}>Chat id</label>
            <input id={`${f}-ci`} className="input" value={chat} readOnly={readOnly} onChange={(e) => setChat(e.target.value)} onBlur={() => chat.trim() !== (node.chat_id ?? "") && onChange({ chat_id: chat.trim() }, "chat id")} />
          </div>
        </>
      ) : (
        <div className="field">
          <label htmlFor={`${f}-ad`}>Webhook address</label>
          <input id={`${f}-ad`} className="input" placeholder="https://" value={address} readOnly={readOnly} onChange={(e) => setAddress(e.target.value)} onBlur={() => address.trim() !== (node.address ?? "") && onChange({ address: address.trim() }, "alert address")} />
        </div>
      )}
      <div className="field">
        <label htmlFor={`${f}-pc`}>When this many of 100 requests fail in a minute</label>
        <input id={`${f}-pc`} className="input" type="number" min={1} max={100} value={percent} readOnly={readOnly} onChange={(e) => setPercent(e.target.value)} onBlur={() => onChange({ error_percent: Math.max(1, Math.min(100, Number(percent) || 20)) }, `alert at ${percent}%`)} />
      </div>
      {isSaved(siteId) && (
        <div className="flex items-center gap-3">
          <button type="button" className="btn btn--secondary" onClick={test}>
            Send a test
          </button>
          {said && <span className="text-[12.5px] text-muted">{said}</span>}
        </div>
      )}
      <p className="text-[12.5px] text-muted">Also when the service behind it is unreachable, and once more when it recovers. Traffic is not changed. The test uses what is saved.</p>
    </>
  );
}
