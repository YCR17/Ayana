"use client";

import { useState } from "react";
import { Check } from "lucide-react";
import { api, apiEnabled, type ApiError } from "@/lib/api";

/** A new password. Other browsers are signed out; this one and personal tokens stay. */
export function ProfilePassword() {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [again, setAgain] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr(null);
    if (next.length < 10) return setErr("Passwords need at least 10 characters");
    if (next !== again) return setErr("The two new passwords are not the same");
    setBusy(true);
    try {
      if (apiEnabled) await api.post("/v1/me/password", { current, next });
      setCurrent("");
      setNext("");
      setAgain("");
      setDone(true);
      setTimeout(() => setDone(false), 3000);
    } catch (e) {
      setErr((e as ApiError).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={save} noValidate className="tile flex flex-col gap-4">
      <div>
        <h2 className="text-[17px] font-medium">Password</h2>
        <p className="mt-1 text-[13.5px] text-muted">Your other browsers are signed out when it changes.</p>
      </div>
      <div className="field">
        <label htmlFor="pw-current">Current password</label>
        <input id="pw-current" type="password" className="input bg-bg" value={current} onChange={(e) => setCurrent(e.target.value)} autoComplete="current-password" />
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="field">
          <label htmlFor="pw-next">New password</label>
          <input id="pw-next" type="password" className="input bg-bg" value={next} onChange={(e) => setNext(e.target.value)} autoComplete="new-password" />
        </div>
        <div className="field">
          <label htmlFor="pw-again">New password again</label>
          <input id="pw-again" type="password" className="input bg-bg" value={again} onChange={(e) => setAgain(e.target.value)} autoComplete="new-password" />
        </div>
      </div>
      {err && <p className="text-[13px] text-err">{err}</p>}
      {done && (
        <p className="flex items-center gap-2 text-[13px] text-ok">
          <Check size={14} /> Password changed
        </p>
      )}
      <button type="submit" className="btn btn--primary self-start" disabled={busy || !current || !next} aria-busy={busy}>
        {busy ? "Changing…" : "Change password"}
      </button>
    </form>
  );
}
