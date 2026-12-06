"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Camera, Download, History, RotateCcw, Upload, X } from "lucide-react";
import type { ApiBackup, ApiChange, ApiEdgeSnapshot, ApiEdgeState } from "@/lib/api-types";
import { downloadBackup, getSnapshot, listSnapshots, parseBackup, previewRestore, restore, rollbackTo, takeSnapshot } from "@/lib/edge-ops";
import { downloadText } from "@/lib/download";
import { cn } from "@/lib/format";
import type { ApiError } from "@/lib/api";

export type Preview = { snapshot: ApiEdgeSnapshot & { state: ApiEdgeState }; changes: ApiChange[] };

const opWord: Record<ApiChange["op"], string> = { added: "comes back", changed: "goes back", removed: "is removed" };
const opTone: Record<ApiChange["op"], string> = { added: "bg-ok", changed: "bg-accent", removed: "bg-err" };

function ago(iso: string) {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(iso).toLocaleDateString([], { day: "numeric", month: "short" });
}

export function ChangeList({ changes, restoreWords = false }: { changes: ApiChange[]; restoreWords?: boolean }) {
  if (changes.length === 0) return <p className="text-[13px] text-muted">Same as the edge now. Nothing would change.</p>;
  return (
    <ul className="flex flex-col gap-1">
      {changes.map((c) => (
        <li key={c.kind + c.id} className="flex items-center gap-2.5 text-[13px]">
          <span className={cn("h-3.5 w-1 shrink-0 rounded-full", opTone[c.op])} />
          <span className="min-w-0 flex-1 truncate">
            <span className="text-muted">{c.kind === "site" ? "Site" : "Service"} </span>
            <span className="font-medium">{c.name}</span>
          </span>
          <span className="shrink-0 text-[12px] text-muted">{restoreWords ? opWord[c.op] : c.op}</span>
        </li>
      ))}
    </ul>
  );
}

/** The edge-wide timeline: every change to any site or service, with rollback, backup and restore. */
export function Timeline({
  open,
  onClose,
  preview,
  onPreview,
  blocked,
  onDone,
  stamp,
}: {
  open: boolean;
  onClose: () => void;
  preview: Preview | null;
  onPreview: (p: Preview | null) => void;
  /** a reason rollback and restore must wait (unapplied changes), or null */
  blocked: string | null;
  onDone: (message: string) => void;
  /** changes when the edge changes, so the list reloads */
  stamp: string;
}) {
  const [snaps, setSnaps] = useState<ApiEdgeSnapshot[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [note, setNote] = useState("");
  const [noting, setNoting] = useState(false);
  const [restoring, setRestoring] = useState<{ file: string; backup: ApiBackup; changes: ApiChange[] } | null>(null);
  const file = useRef<HTMLInputElement>(null);

  const load = useCallback(() => {
    listSnapshots()
      .then((s) => {
        setSnaps(s);
        setErr(null);
      })
      .catch((e: Error) => setErr(e.message));
  }, []);

  useEffect(() => {
    if (open) load();
  }, [open, load, stamp]);

  const fail = (e: unknown) => {
    const a = e as ApiError;
    setErr(a.problems?.length ? a.problems.map((p) => `${p.path}: ${p.message}`).join(" · ") : (a.message ?? String(e)));
  };

  const pick = async (id: number) => {
    setConfirming(false);
    setErr(null);
    if (preview?.snapshot.id === id) return onPreview(null);
    try {
      onPreview(await getSnapshot(id));
    } catch (e) {
      fail(e);
    }
  };

  const rollback = async () => {
    if (!preview) return;
    setBusy(true);
    try {
      const changes = await rollbackTo(preview.snapshot.id);
      onPreview(null);
      setConfirming(false);
      onDone(`Rolled back to #${preview.snapshot.id} · ${changes.length} ${changes.length === 1 ? "change" : "changes"}, no reload`);
      load();
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };

  const backup = async () => {
    try {
      const { name, text } = await downloadBackup();
      downloadText(name, text);
      onDone(`Saved ${name}`);
    } catch (e) {
      fail(e);
    }
  };

  const readFile = async (f: File) => {
    setErr(null);
    try {
      const b = parseBackup(await f.text());
      setRestoring({ file: f.name, backup: b, changes: await previewRestore(b) });
      onPreview(null);
    } catch (e) {
      fail(e);
    }
  };

  const doRestore = async () => {
    if (!restoring) return;
    setBusy(true);
    try {
      await restore(restoring.backup);
      onDone(`Restored ${restoring.file} · ${restoring.changes.length} ${restoring.changes.length === 1 ? "change" : "changes"}`);
      setRestoring(null);
      load();
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };

  const mark = async () => {
    setBusy(true);
    try {
      await takeSnapshot(note.trim());
      setNote("");
      setNoting(false);
      load();
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };

  const max = Math.max(1, ...snaps.map((s) => s.sites + s.services));
  const bars = [...snaps].reverse().slice(-40);

  return (
    <aside
      aria-label="Edge history"
      aria-hidden={!open}
      inert={!open}
      className={cn(
        "absolute inset-y-0 right-0 z-20 flex w-full max-w-[400px] flex-col bg-bg transition-[transform,box-shadow] duration-200 ease-[cubic-bezier(.2,.8,.2,1)]",
        open ? "translate-x-0 shadow-[-24px_0_48px_rgba(17,17,17,0.08)]" : "translate-x-full",
      )}
    >
      <div className="flex items-start gap-3 px-6 pt-5 pb-4">
        <span className="grid size-9 place-items-center rounded-xl bg-ink text-white">
          <History size={17} strokeWidth={1.7} />
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="text-[17px] font-medium">History</h2>
          <p className="text-[12.5px] text-muted">The whole edge after every change</p>
        </div>
        <button type="button" onClick={onClose} aria-label="Close history" className="btn btn--quiet -mr-2 size-9 px-0">
          <X size={17} />
        </button>
      </div>

      {/* Sites and services over time: a tall bar is a bigger edge. */}
      {bars.length > 1 && (
        <div className="flex h-10 items-end gap-[3px] px-6" aria-hidden>
          {bars.map((s) => (
            <button
              key={s.id}
              type="button"
              tabIndex={-1}
              onClick={() => void pick(s.id)}
              title={`#${s.id} · ${s.summary}`}
              className={cn("w-1.5 shrink-0 rounded-full transition-colors", preview?.snapshot.id === s.id ? "bg-accent" : "bg-ink/15 hover:bg-ink/40")}
              style={{ height: `${20 + ((s.sites + s.services) / max) * 80}%` }}
            />
          ))}
        </div>
      )}

      <div className="flex flex-wrap gap-2 border-b border-line px-6 py-4">
        <button type="button" className="btn btn--secondary btn--sm" onClick={() => setNoting((v) => !v)} aria-expanded={noting}>
          <Camera size={14} /> Snapshot
        </button>
        <button type="button" className="btn btn--secondary btn--sm" onClick={() => void backup()}>
          <Download size={14} /> Backup
        </button>
        <button type="button" className="btn btn--secondary btn--sm" onClick={() => file.current?.click()} disabled={!!blocked} title={blocked ?? undefined}>
          <Upload size={14} /> Restore
        </button>
        <input
          ref={file}
          type="file"
          accept="application/json,.json"
          className="sr-only"
          tabIndex={-1}
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void readFile(f);
            e.target.value = "";
          }}
        />
        {noting && (
          <form
            className="flex w-full gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void mark();
            }}
          >
            <label htmlFor="snap-note" className="sr-only">
              Note
            </label>
            <input id="snap-note" autoFocus className="input h-9 flex-1" placeholder="Before the migration" value={note} onChange={(e) => setNote(e.target.value)} />
            <button type="submit" className="btn btn--primary btn--sm h-9" disabled={busy}>
              Save
            </button>
          </form>
        )}
      </div>

      {err && <p className="mx-6 mt-4 rounded-lg bg-err-soft px-3 py-2 text-[13px] text-err">{err}</p>}

      {restoring && (
        <div className="mx-6 mt-4 flex flex-col gap-3 rounded-xl bg-surface p-4">
          <p className="text-[13.5px]">
            Restore <span className="font-medium">{restoring.file}</span>
            <span className="block text-[12.5px] text-muted">
              From {new Date(restoring.backup.created_at).toLocaleString()} · {restoring.backup.state.sites.length} sites, {restoring.backup.state.services.length} services
            </span>
          </p>
          <ChangeList changes={restoring.changes} restoreWords />
          <p className="text-[12.5px] text-muted">The edge as it is now is kept on this timeline, so you can come back to it. Logins that exist only in the file need new passwords.</p>
          <div className="flex gap-2">
            <button type="button" className="btn btn--primary btn--sm" disabled={busy || restoring.changes.length === 0} aria-busy={busy} onClick={() => void doRestore()}>
              {busy ? "Restoring…" : "Restore"}
            </button>
            <button type="button" className="btn btn--quiet btn--sm" onClick={() => setRestoring(null)}>
              Cancel
            </button>
          </div>
        </div>
      )}

      <ol className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
        {snaps.map((s, i) => {
          const on = preview?.snapshot.id === s.id;
          return (
            <li key={s.id} className="relative">
              {i < snaps.length - 1 && <span aria-hidden className="absolute top-9 bottom-0 left-[30px] w-px bg-line" />}
              <button
                type="button"
                onClick={() => void pick(s.id)}
                aria-pressed={on}
                className={cn("relative flex w-full items-start gap-3 rounded-xl px-3 py-2.5 text-left transition-colors", on ? "bg-ink text-white" : "hover:bg-surface")}
              >
                <span className={cn("num grid h-6 min-w-9 shrink-0 place-items-center rounded-md px-1.5 text-[11.5px] font-medium", on ? "bg-white text-ink" : i === 0 ? "bg-accent text-white" : "bg-surface-2 text-ink-2")}>
                  {i === 0 ? "Now" : `#${s.id}`}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[13.5px] font-medium">{s.summary}</span>
                  <span className={cn("block text-[12px]", on ? "text-white/65" : "text-muted")}>
                    {s.author} · {ago(s.created_at)} · {s.sites} sites · {s.services} services
                  </span>
                </span>
              </button>
              {on && preview && (
                <div className="mx-3 mt-2 mb-3 flex flex-col gap-3 rounded-xl bg-surface p-4">
                  <p className="label">Rolling back here</p>
                  <ChangeList changes={preview.changes} restoreWords />
                  {i > 0 &&
                    (confirming ? (
                      <div className="flex flex-wrap items-center gap-2">
                        <button type="button" className="btn btn--accent btn--sm" disabled={busy || !!blocked} aria-busy={busy} onClick={() => void rollback()}>
                          {busy ? "Rolling back…" : "Yes, roll back"}
                        </button>
                        <button type="button" className="btn btn--quiet btn--sm" onClick={() => setConfirming(false)}>
                          Cancel
                        </button>
                        <span className="w-full text-[12px] text-muted">Every site and service switches at once. Now stays on the timeline.</span>
                      </div>
                    ) : (
                      <button type="button" className="btn btn--primary btn--sm self-start" disabled={!!blocked || preview.changes.length === 0} title={blocked ?? undefined} onClick={() => setConfirming(true)}>
                        <RotateCcw size={14} /> Roll back to #{s.id}
                      </button>
                    ))}
                  {blocked && <p className="text-[12.5px] text-warn">{blocked}</p>}
                </div>
              )}
            </li>
          );
        })}
        {snaps.length === 0 && !err && <li className="px-3 py-8 text-center text-[13px] text-muted">Loading the timeline…</li>}
      </ol>
    </aside>
  );
}
