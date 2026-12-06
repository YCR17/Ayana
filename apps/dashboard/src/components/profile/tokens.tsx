"use client";

import { useCallback, useEffect, useState } from "react";
import { Check, Copy, KeyRound, Trash2 } from "lucide-react";
import { api, apiEnabled, type ApiError } from "@/lib/api";

type Token = { id: string; label: string; prefix: string; created_at: string; last_used?: string };

const day = (iso?: string) => (iso ? new Date(iso).toLocaleDateString([], { day: "numeric", month: "short", year: "numeric" }) : "");

/** Personal API tokens: they act as you, for scripts, CI and GitOps. Shown once. */
export function ProfileTokens() {
  const [list, setList] = useState<Token[]>([]);
  const [label, setLabel] = useState("");
  const [fresh, setFresh] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    if (!apiEnabled) return;
    api
      .get<Token[]>("/v1/me/tokens")
      .then((t) => (setList(t), setErr(null)))
      .catch((e: ApiError) => setErr(e.message));
  }, []);
  useEffect(load, [load]);

  const create = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setErr(null);
    setBusy(true);
    try {
      if (apiEnabled) {
        const r = await api.post<{ token: string; item: Token }>("/v1/me/tokens", { label: label.trim() });
        setFresh(r.token);
        load();
      } else {
        const secret = "ayt_" + Array.from({ length: 48 }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");
        setList((l) => [{ id: secret.slice(-8), label: label.trim() || "Unnamed token", prefix: secret.slice(0, 10), created_at: new Date().toISOString() }, ...l]);
        setFresh(secret);
      }
      setCopied(false);
      setLabel("");
    } catch (e) {
      setErr((e as ApiError).message);
    } finally {
      setBusy(false);
    }
  };

  const revoke = (id: string) =>
    (apiEnabled ? api.del(`/v1/me/tokens/${id}`) : Promise.resolve())
      .then(() => (apiEnabled ? load() : setList((l) => l.filter((x) => x.id !== id))))
      .catch((e: ApiError) => setErr(e.message));

  return (
    <section className="tile flex flex-col gap-4" aria-labelledby="tokens-h">
      <div>
        <h2 id="tokens-h" className="text-[17px] font-medium">
          Personal API tokens · {list.length}
        </h2>
        <p className="mt-1 text-[13.5px] text-muted">For scripts, CI and GitOps. A token acts as you; revoke it the moment it leaks.</p>
      </div>
      {fresh && (
        <div className="rounded-xl border border-accent bg-accent-soft p-4">
          <p className="text-[13px] font-medium text-accent">Copy this token now. It is not shown again.</p>
          <div className="mt-2 flex items-center gap-2">
            <code className="min-w-0 flex-1 truncate font-mono text-[12.5px]">{fresh}</code>
            <button type="button" className="btn btn--secondary btn--sm" onClick={() => (navigator.clipboard?.writeText(fresh), setCopied(true))}>
              {copied ? <Check size={14} /> : <Copy size={14} />} {copied ? "Copied" : "Copy"}
            </button>
          </div>
          <pre className="code mt-3 text-[12px]">{`curl -H "Authorization: Bearer ${fresh.slice(0, 12)}…" ${apiEnabled ? "" : "http://edge:9090"}/v1/domains`}</pre>
        </div>
      )}
      {err && <p className="text-[13px] text-err">{err}</p>}
      <ul className="flex flex-col">
        {list.map((t) => (
          <li key={t.id} className="flex items-center gap-3 border-b border-line py-3 last:border-0">
            <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-surface text-ink-2">
              <KeyRound size={16} strokeWidth={1.6} />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate font-medium">{t.label}</span>
              <span className="block truncate text-[12.5px] text-muted">
                <span className="font-mono">{t.prefix}…</span> · made {day(t.created_at)} · {t.last_used ? `used ${day(t.last_used)}` : "never used"}
              </span>
            </span>
            <button type="button" aria-label={`Revoke ${t.label}`} className="btn btn--quiet size-9 px-0 text-muted hover:text-err" onClick={() => void revoke(t.id)}>
              <Trash2 size={15} />
            </button>
          </li>
        ))}
        {list.length === 0 && <li className="py-2 text-[13.5px] text-muted">No tokens yet.</li>}
      </ul>
      <form onSubmit={create} className="flex flex-wrap gap-2">
        <label htmlFor="token-label" className="sr-only">
          What is it for?
        </label>
        <input id="token-label" className="input min-w-0 flex-1 bg-bg" placeholder="What is it for? e.g. GitHub Actions" value={label} onChange={(e) => setLabel(e.target.value)} />
        <button type="submit" className="btn btn--primary" disabled={busy} aria-busy={busy}>
          Create token
        </button>
      </form>
    </section>
  );
}
