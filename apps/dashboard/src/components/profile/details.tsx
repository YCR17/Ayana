"use client";

import { useState } from "react";
import { Check } from "lucide-react";
import { api, apiEnabled, type ApiError } from "@/lib/api";
import { useSession, usernameRe, type Me } from "@/lib/session";

/** Name, username and email. Changing what you sign in with asks for your password. */
export function ProfileDetails({ me }: { me: Me }) {
  const setUser = useSession((s) => s.setUser);
  const [name, setName] = useState(me.name);
  const [username, setUsername] = useState(me.username);
  const [email, setEmail] = useState(me.email);
  const [password, setPassword] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);

  const signInChanged = username.trim() !== me.username || email.trim().toLowerCase() !== me.email;
  const dirty = signInChanged || name.trim() !== me.name;

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr(null);
    if (!name.trim()) return setErr("Write a name");
    if (!usernameRe.test(username.trim())) return setErr("Usernames are 3–32 lowercase letters, digits, dots, dashes or underscores");
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email.trim())) return setErr("Write an email address, like you@example.com");
    if (signInChanged && apiEnabled && !password) return setErr("Your current password is needed to change your username or email");
    setBusy(true);
    try {
      const body = { name: name.trim(), username: username.trim(), email: email.trim(), password };
      const u = apiEnabled ? await api.put<Me>("/v1/me", body) : { ...me, ...body };
      setUser(u);
      setPassword("");
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
    } catch (e) {
      setErr((e as ApiError).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={save} noValidate className="tile flex flex-col gap-4">
      <h2 className="text-[17px] font-medium">Details</h2>
      <div className="field">
        <label htmlFor="p-name">Name</label>
        <input id="p-name" className="input bg-bg" value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" />
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="field">
          <label htmlFor="p-user">Username</label>
          <input id="p-user" className="input bg-bg" value={username} onChange={(e) => setUsername(e.target.value.toLowerCase())} autoComplete="username" spellCheck={false} />
        </div>
        <div className="field">
          <label htmlFor="p-email">Email</label>
          <input id="p-email" type="email" className="input bg-bg" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" />
        </div>
      </div>
      {signInChanged && (
        <div className="field">
          <label htmlFor="p-confirm">Current password</label>
          <input id="p-confirm" type="password" className="input bg-bg" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" />
          <p className="text-[12.5px] text-muted">You sign in with these, so your password confirms it’s you.</p>
        </div>
      )}
      {err && <p className="text-[13px] text-err">{err}</p>}
      <button type="submit" className="btn btn--primary self-start" disabled={!dirty || busy} aria-busy={busy}>
        {saved ? <Check size={14} /> : null} {busy ? "Saving…" : saved ? "Saved" : "Save"}
      </button>
    </form>
  );
}
