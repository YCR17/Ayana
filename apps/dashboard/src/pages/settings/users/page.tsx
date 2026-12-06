"use client";

import { useCallback, useEffect, useState } from "react";
import { Pencil, Plus, Trash2 } from "lucide-react";
import { api, apiEnabled, type ApiError } from "@/lib/api";
import { initials, sampleUser, useSession, usernameRe, type Me } from "@/lib/session";
import { Modal } from "@/components/ui/modal";
import { Card } from "@/components/settings/card";

type Draft = { name: string; username: string; email: string; password: string };
const blank: Draft = { name: "", username: "", email: "", password: "" };

const when = (iso?: string) => (iso ? new Date(iso).toLocaleString([], { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "never");

/** What is wrong with a user form; the password is required only for new users. */
function problem(d: Draft, isNew: boolean): string | null {
  if (!d.name.trim()) return "Write a name";
  if (!usernameRe.test(d.username.trim().toLowerCase())) return "Usernames are 3–32 lowercase letters, digits, dots, dashes or underscores";
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(d.email.trim())) return "Write an email address, like you@example.com";
  if ((isNew || d.password) && d.password.length < 10) return "Passwords need at least 10 characters";
  return null;
}

function UserForm({ d, set, isNew, idp }: { d: Draft; set: (p: Partial<Draft>) => void; isNew: boolean; idp: string }) {
  return (
    <div className="flex flex-col gap-4">
      <div className="field">
        <label htmlFor={`${idp}-name`}>Name</label>
        <input id={`${idp}-name`} className="input" value={d.name} onChange={(e) => set({ name: e.target.value })} autoComplete="off" />
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="field">
          <label htmlFor={`${idp}-user`}>Username</label>
          <input id={`${idp}-user`} className="input" value={d.username} onChange={(e) => set({ username: e.target.value.toLowerCase() })} autoComplete="off" spellCheck={false} />
        </div>
        <div className="field">
          <label htmlFor={`${idp}-email`}>Email</label>
          <input id={`${idp}-email`} type="email" className="input" value={d.email} onChange={(e) => set({ email: e.target.value })} autoComplete="off" />
        </div>
      </div>
      <div className="field">
        <label htmlFor={`${idp}-pw`}>{isNew ? "Password" : "New password (leave empty to keep theirs)"}</label>
        <input id={`${idp}-pw`} type="password" className="input" value={d.password} onChange={(e) => set({ password: e.target.value })} autoComplete="new-password" />
        <p className="text-[12.5px] text-muted">{isNew ? "At least 10 characters. They can change it from their profile." : "Setting one signs them out everywhere."}</p>
      </div>
    </div>
  );
}

export default function UsersSettingsPage() {
  const me = useSession((s) => s.user);
  const [users, setUsers] = useState<Me[]>(apiEnabled ? [] : [sampleUser, { ...sampleUser, id: "usr_budi", name: "Budi", username: "budi", email: "budi@team.example", last_login: undefined }]);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [add, setAdd] = useState<Draft>(blank);
  const [editing, setEditing] = useState<Me | null>(null);
  const [edit, setEdit] = useState<Draft>(blank);
  const [removing, setRemoving] = useState<Me | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    if (!apiEnabled) return;
    api
      .get<Me[]>("/v1/users")
      .then((u) => (setUsers(u), setLoadErr(null)))
      .catch((e: ApiError) => setLoadErr(e.message));
  }, []);
  useEffect(load, [load]);

  const run = async (f: () => Promise<void>, done: () => void) => {
    setBusy(true);
    setErr(null);
    try {
      await f();
      done();
      load();
    } catch (e) {
      setErr((e as ApiError).message);
    } finally {
      setBusy(false);
    }
  };

  const create = () => {
    const p = problem(add, true);
    if (p) return setErr(p);
    const body = { ...add, username: add.username.trim().toLowerCase(), email: add.email.trim() };
    void run(
      async () => {
        if (apiEnabled) await api.post("/v1/users", body);
        else setUsers((u) => [...u, { id: `usr_${body.username}`, name: body.name, username: body.username, email: body.email, created_at: new Date().toISOString() }]);
      },
      () => (setAdding(false), setAdd(blank)),
    );
  };

  const save = () => {
    if (!editing) return;
    const p = problem(edit, false);
    if (p) return setErr(p);
    const body = { name: edit.name, username: edit.username.trim().toLowerCase(), email: edit.email.trim(), password: edit.password || undefined };
    void run(
      async () => {
        if (apiEnabled) {
          const u = await api.put<Me>(`/v1/users/${editing.id}`, body);
          if (u.id === me?.id) useSession.getState().setUser(u);
        } else setUsers((list) => list.map((x) => (x.id === editing.id ? { ...x, name: body.name, username: body.username, email: body.email } : x)));
      },
      () => setEditing(null),
    );
  };

  const remove = () => {
    if (!removing) return;
    void run(
      async () => {
        if (apiEnabled) await api.del(`/v1/users/${removing.id}`);
        else setUsers((list) => list.filter((x) => x.id !== removing.id));
      },
      () => setRemoving(null),
    );
  };

  return (
    <Card id="users" title={`Users · ${users.length}`} hint="Everyone here can sign in to this dashboard with their username or email and password.">
      {loadErr && <p className="text-[13.5px] text-err">{loadErr}</p>}
      <ul className="flex flex-col">
        {users.map((u) => {
          const you = u.id === me?.id;
          return (
            <li key={u.id} className="grid grid-cols-[40px_minmax(0,1fr)_auto] items-center gap-3 border-b border-line py-3 last:border-0">
              <span className="grid size-10 place-items-center rounded-full bg-ink text-[13px] font-medium text-white">{initials(u.name)}</span>
              <span className="min-w-0">
                <span className="block truncate font-medium">
                  {u.name}
                  <span className="ml-2 text-[12.5px] font-normal text-muted">@{u.username}</span>
                  {you && <span className="ml-2 rounded-md bg-surface-2 px-1.5 py-0.5 text-[11.5px] font-normal text-ink-2">you</span>}
                </span>
                <span className="block truncate text-[12.5px] text-muted">
                  {u.email} · last signed in {when(u.last_login)}
                </span>
              </span>
              <span className="flex gap-1">
                <button
                  type="button"
                  aria-label={`Edit ${u.name}`}
                  className="btn btn--quiet size-9 px-0 text-muted"
                  onClick={() => (setEditing(u), setEdit({ name: u.name, username: u.username, email: u.email, password: "" }), setErr(null))}
                >
                  <Pencil size={15} />
                </button>
                {!you && (
                  <button type="button" aria-label={`Remove ${u.name}`} className="btn btn--quiet size-9 px-0 text-muted hover:text-err" onClick={() => (setRemoving(u), setErr(null))}>
                    <Trash2 size={15} />
                  </button>
                )}
              </span>
            </li>
          );
        })}
      </ul>
      <button type="button" className="btn btn--primary self-start" onClick={() => (setAdding(true), setErr(null))}>
        <Plus size={15} /> Add a user
      </button>

      <Modal
        open={adding}
        onClose={() => setAdding(false)}
        title="Add a user"
        sub="They sign in with this username or email and password."
        footer={
          <div className="flex flex-col gap-2">
            <button type="button" className="btn btn--primary self-start" disabled={busy} aria-busy={busy} onClick={create}>
              {busy ? "Adding…" : "Add user"}
            </button>
            {err && <p className="text-[13px] text-err">{err}</p>}
          </div>
        }
      >
        <UserForm d={add} set={(p) => (setAdd((d) => ({ ...d, ...p })), setErr(null))} isNew idp="add" />
      </Modal>

      <Modal
        open={!!editing}
        onClose={() => setEditing(null)}
        title={editing ? `Edit ${editing.name}` : ""}
        sub={editing ? `@${editing.username}` : undefined}
        footer={
          <div className="flex flex-col gap-2">
            <button type="button" className="btn btn--primary self-start" disabled={busy} aria-busy={busy} onClick={save}>
              {busy ? "Saving…" : "Save"}
            </button>
            {err && <p className="text-[13px] text-err">{err}</p>}
          </div>
        }
      >
        <UserForm d={edit} set={(p) => (setEdit((d) => ({ ...d, ...p })), setErr(null))} isNew={false} idp="edit" />
      </Modal>

      <Modal
        open={!!removing}
        onClose={() => setRemoving(null)}
        title={removing ? `Remove ${removing.name}?` : ""}
        sub="They are signed out everywhere and their personal API tokens stop working. Their changes stay on the timeline."
        footer={
          <div className="flex flex-col gap-2">
            <button type="button" className="btn btn--danger self-start" disabled={busy} aria-busy={busy} onClick={remove}>
              {busy ? "Removing…" : "Remove user"}
            </button>
            {err && <p className="text-[13px] text-err">{err}</p>}
          </div>
        }
      >
        <p className="text-[14px] text-ink-2">
          {removing?.email} · @{removing?.username}
        </p>
      </Modal>
    </Card>
  );
}
