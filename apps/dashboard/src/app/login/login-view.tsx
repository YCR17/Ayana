"use client";

import { useEffect, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { Eye, EyeOff } from "lucide-react";
import type { ApiError } from "@/lib/api";
import { apiEnabled } from "@/lib/api";
import { usernameRe, useSession } from "@/lib/session";
import { cn } from "@/lib/format";
import { Logo } from "@/components/shell/logo";

/* The left half: traffic coming in, through the edge, out to services. Drawn, not described. */
function EdgePicture() {
  const lanes = [70, 150, 230, 310, 390];
  const outs = [110, 230, 350];
  const curve = (x1: number, y1: number, x2: number, y2: number) => `M${x1} ${y1} C${(x1 + x2) / 2} ${y1} ${(x1 + x2) / 2} ${y2} ${x2} ${y2}`;
  return (
    <svg viewBox="0 0 560 460" className="h-auto w-full max-w-[560px]" aria-hidden>
      {lanes.map((y, i) => (
        <g key={y}>
          <path d={curve(40, y, 250, 230)} fill="none" stroke="rgba(255,255,255,0.12)" strokeWidth={2} />
          <path d={curve(40, y, 250, 230)} fill="none" stroke="#fff" strokeWidth={2.5} strokeLinecap="round" strokeDasharray="4 20" className="edge-flow" style={{ animationDuration: `${1.1 + i * 0.17}s` }} />
          <circle cx={40} cy={y} r={7} fill="rgba(255,255,255,0.85)" />
        </g>
      ))}
      {outs.map((y, i) => (
        <g key={y}>
          <path d={curve(310, 230, 500, y)} fill="none" stroke="rgba(255,255,255,0.12)" strokeWidth={3} />
          <path d={curve(310, 230, 500, y)} fill="none" stroke="var(--accent)" strokeWidth={3} strokeLinecap="round" strokeDasharray="5 19" className="edge-flow" style={{ animationDuration: `${0.8 + i * 0.2}s` }} />
          <rect x={500} y={y - 18} width={44} height={36} rx={10} fill="rgba(255,255,255,0.1)" stroke="rgba(255,255,255,0.25)" />
          <rect x={512} y={y - 5} width={20} height={3} rx={1.5} fill="rgba(255,255,255,0.7)" />
          <rect x={512} y={y + 2} width={14} height={3} rx={1.5} fill="rgba(255,255,255,0.4)" />
        </g>
      ))}
      <rect x={250} y={170} width={60} height={120} rx={16} fill="#fff" />
      {[0, 1, 2, 3, 4].map((i) => (
        <rect key={i} x={262} y={186 + i * 18} width={36} height={8} rx={4} fill={i === 3 ? "var(--accent)" : "#111"} opacity={i === 3 ? 1 : 0.85} />
      ))}
    </svg>
  );
}

function Password({ id, label, value, onChange, autoComplete }: { id: string; label: string; value: string; onChange: (v: string) => void; autoComplete: string }) {
  const [show, setShow] = useState(false);
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <div className="relative">
        <input id={id} type={show ? "text" : "password"} className="input h-11 pr-11" value={value} onChange={(e) => onChange(e.target.value)} autoComplete={autoComplete} required />
        <button type="button" aria-label={show ? "Hide password" : "Show password"} onClick={() => setShow((s) => !s)} className="absolute top-1/2 right-1.5 grid size-8 -translate-y-1/2 place-items-center rounded-md text-muted hover:text-ink">
          {show ? <EyeOff size={16} /> : <Eye size={16} />}
        </button>
      </div>
    </div>
  );
}

/** Four bars that fill as the password gets longer and more varied. */
function Strength({ value }: { value: string }) {
  const score = Math.min(4, (value.length >= 10 ? 1 : 0) + (value.length >= 14 ? 1 : 0) + (/[A-Z]/.test(value) && /[a-z]/.test(value) ? 1 : 0) + (/[\d\W]/.test(value) ? 1 : 0));
  return (
    <div className="flex gap-1" aria-label={`Password strength ${score} of 4`}>
      {[0, 1, 2, 3].map((i) => (
        <span key={i} className={cn("h-1 flex-1 rounded-full transition-colors", i < score ? (score < 2 ? "bg-warn" : "bg-ok") : "bg-surface-2")} />
      ))}
    </div>
  );
}

export function LoginView() {
  const router = useRouter();
  const params = useSearchParams();
  const next = params.get("next") && params.get("next")!.startsWith("/") && !params.get("next")!.startsWith("/login") ? params.get("next")! : "/";
  const status = useSession((s) => s.status);
  const login = useSession((s) => s.login);
  const setup = useSession((s) => s.setup);

  const [who, setWho] = useState("");
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [username, setUsername] = useState("");
  const [email, setEmail] = useState("");
  const [confirm, setConfirm] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Someone signed in already (another tab, or just now): on to where they were going.
  useEffect(() => {
    if (status === "signed-in") router.replace(next);
  }, [status, next, router]);

  const first = status === "setup";

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr(null);
    if (first) {
      if (!name.trim()) return setErr("Write your name");
      if (!usernameRe.test(username.trim())) return setErr("Usernames are 3–32 lowercase letters, digits, dots, dashes or underscores");
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email.trim())) return setErr("Write an email address, like you@example.com");
      if (password.length < 10) return setErr("Passwords need at least 10 characters");
      if (password !== confirm) return setErr("The two passwords are not the same");
    }
    setBusy(true);
    try {
      if (first) await setup({ name: name.trim(), username: username.trim(), email: email.trim(), password });
      else await login(who.trim(), password);
    } catch (e) {
      setErr((e as ApiError).message);
      setBusy(false);
    }
  };

  return (
    <div className="grid min-h-screen lg:grid-cols-[minmax(0,1.1fr)_minmax(420px,1fr)]">
      <div className="relative hidden flex-col justify-between overflow-hidden bg-[#141414] p-10 text-white lg:flex">
        <Logo invert />
        <div className="grid place-items-center">
          <EdgePicture />
        </div>
        <p className="max-w-[420px] text-[15px] text-white/60">Every visit, through one edge, to the right service.</p>
      </div>

      <div className="flex flex-col justify-center px-6 py-12 sm:px-12">
        <div className="mx-auto w-full max-w-[380px]">
          <div className="mb-10 lg:hidden">
            <Logo />
          </div>
          <h1 className="text-h1">{first ? "Set up this edge" : "Sign in"}</h1>
          <p className="mt-2 text-[14.5px] text-muted">{first ? "Create the first account. You can add more people later in Settings → Users." : "With your username or email."}</p>

          <form onSubmit={submit} noValidate className="mt-8 flex flex-col gap-4" aria-busy={busy}>
            {status === "unknown" ? (
              <div className="flex flex-col gap-4" aria-hidden>
                <div className="h-11 animate-pulse rounded-lg bg-surface" />
                <div className="h-11 animate-pulse rounded-lg bg-surface" />
              </div>
            ) : first ? (
              <>
                <div className="field">
                  <label htmlFor="name">Your name</label>
                  <input id="name" className="input h-11" value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" autoFocus required />
                </div>
                <div className="grid gap-4 sm:grid-cols-2">
                  <div className="field">
                    <label htmlFor="username">Username</label>
                    <input id="username" className="input h-11" value={username} onChange={(e) => setUsername(e.target.value.toLowerCase())} autoComplete="username" spellCheck={false} required />
                  </div>
                  <div className="field">
                    <label htmlFor="email">Email</label>
                    <input id="email" type="email" className="input h-11" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" required />
                  </div>
                </div>
                <Password id="password" label="Password" value={password} onChange={setPassword} autoComplete="new-password" />
                <Strength value={password} />
                <Password id="confirm" label="Password again" value={confirm} onChange={setConfirm} autoComplete="new-password" />
              </>
            ) : (
              <>
                <div className="field">
                  <label htmlFor="who">Username or email</label>
                  <input id="who" className="input h-11" value={who} onChange={(e) => setWho(e.target.value)} autoComplete="username" spellCheck={false} autoFocus required />
                </div>
                <Password id="password" label="Password" value={password} onChange={setPassword} autoComplete="current-password" />
              </>
            )}

            {err && (
              <p role="alert" className="rounded-lg bg-err-soft px-3 py-2 text-[13.5px] text-err">
                {err}
              </p>
            )}
            <button type="submit" className="btn btn--primary h-11" disabled={busy || status === "unknown"}>
              {busy ? (first ? "Creating…" : "Signing in…") : first ? "Create account and continue" : "Sign in"}
            </button>
            {!apiEnabled && <p className="text-center text-[12.5px] text-muted">Sample data: any username and password works.</p>}
          </form>
        </div>
      </div>
    </div>
  );
}
