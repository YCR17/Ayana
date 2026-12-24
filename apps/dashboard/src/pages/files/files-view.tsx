import { useCallback, useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { Download, File, Folder, History, Pencil, Trash2, Upload } from "lucide-react";

import { api, apiEnabled, fetchFile, sendFile, type ApiError } from "@/lib/api";
import { Modal } from "@/components/ui/modal";

type Entry = { name: string; dir: boolean; size: number; modified: string };

const size = (b: number) => (b >= 1 << 20 ? `${(b / (1 << 20)).toFixed(1)} MB` : b >= 1024 ? `${Math.round(b / 1024)} KB` : `${b} B`);
const TEXT = /\.(html?|css|js|mjs|cjs|jsx|ts|tsx|json|xml|svg|txt|md|yml|yaml|toml|ini|conf|csv|map|webmanifest)$|^\.|^_/i;
const EDIT_LIMIT = 1 << 20;
const q = encodeURIComponent;

/** The file manager: folders of files Ayana keeps, which a Static files step serves. */
export function FilesView() {
  const [params, setParams] = useSearchParams();
  const at = params.get("path") ?? "";
  const go = (p: string) => setParams(p ? { path: p } : {});
  const join = (name: string) => (at ? `${at}/${name}` : name);

  // The rows of the folder they were read from: another folder's never show while loading.
  const [listed, setListed] = useState<{ at: string; rows: Entry[] } | null>(null);
  const rows = !apiEnabled ? [] : listed?.at === at ? listed.rows : null;
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState("");
  const [over, setOver] = useState(false);
  const [naming, setNaming] = useState<{ from?: string; value: string } | null>(null);
  const [removing, setRemoving] = useState<Entry | null>(null);
  const [editing, setEditing] = useState<{ path: string; text: string; was: string } | null>(null);
  const [versions, setVersions] = useState<string[] | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  const zipper = useRef<HTMLInputElement>(null);

  const load = useCallback(
    () =>
      api.get<Entry[]>(`/v1/files?path=${q(at)}`).then(
        (got) => {
          setListed({ at, rows: got });
          setError(null);
        },
        (e: ApiError) => {
          setListed({ at, rows: [] });
          setError(e.message);
        },
      ),
    [at],
  );
  useEffect(() => {
    if (apiEnabled) void load();
  }, [load]);

  /** Runs a change, then shows the folder as it is now. */
  const act = async (what: string, run: () => Promise<unknown>) => {
    setBusy(what);
    try {
      await run();
      await load();
      return true;
    } catch (e) {
      setError((e as ApiError).message);
      return false;
    } finally {
      setBusy("");
    }
  };

  // A zip dropped on the top level becomes a folder of its name; anywhere else it is a file.
  const upload = (list: FileList | null) => {
    const files = [...(list ?? [])];
    if (!files.length) return;
    void act("Uploading…", async () => {
      for (const f of files) {
        if (!at && /\.zip$/i.test(f.name)) await sendFile("POST", `/v1/files/unzip?folder=${q(f.name.replace(/\.zip$/i, ""))}`, f);
        else await sendFile("PUT", `/v1/files/content?path=${q(join(f.name))}`, f);
      }
    });
  };

  const download = async (name: string) => {
    try {
      const url = URL.createObjectURL(await fetchFile(`/v1/files/content?path=${q(join(name))}`));
      const a = document.createElement("a");
      a.href = url;
      a.download = name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch (e) {
      setError((e as ApiError).message);
    }
  };

  const open = async (e: Entry) => {
    if (e.dir) return go(join(e.name));
    if (!TEXT.test(e.name) || e.size > EDIT_LIMIT) return download(e.name);
    try {
      const text = await (await fetchFile(`/v1/files/content?path=${q(join(e.name))}`)).text();
      setEditing({ path: join(e.name), text, was: text });
    } catch (err) {
      setError((err as ApiError).message);
    }
  };

  const save = async () => {
    if (!editing) return;
    if (await act("Saving…", () => sendFile("PUT", `/v1/files/content?path=${q(editing.path)}`, new Blob([editing.text])))) setEditing(null);
  };

  const name = async () => {
    if (!naming?.value.trim()) return;
    const to = join(naming.value.trim());
    const ok = await act("Saving…", () => (naming.from ? api.post("/v1/files/move", { from: join(naming.from), to }) : api.post("/v1/files/folder", { path: to })));
    if (ok) setNaming(null);
  };

  const parts = at ? at.split("/") : [];
  const site = parts.length === 1 ? parts[0] : null; // a top-level folder can be replaced by a zip

  return (
    <div
      className="page max-w-[1320px]"
      onDragOver={(e) => (e.preventDefault(), setOver(true))}
      onDragLeave={(e) => !e.currentTarget.contains(e.relatedTarget as Node) && setOver(false)}
      onDrop={(e) => (e.preventDefault(), setOver(false), upload(e.dataTransfer.files))}
    >
      <header className="flex flex-wrap items-end justify-between gap-4 pb-8">
        <h1 className="text-h1 flex min-w-0 flex-wrap items-baseline gap-x-2">
          <button type="button" onClick={() => go("")} className={at ? "text-muted hover:text-ink" : undefined}>
            Files
          </button>
          {parts.map((p, i) => (
            <span key={i} className="flex min-w-0 items-baseline gap-2">
              <span className="text-faint">/</span>
              <button type="button" onClick={() => go(parts.slice(0, i + 1).join("/"))} className={i < parts.length - 1 ? "truncate text-muted hover:text-ink" : "truncate"}>
                {p}
              </button>
            </span>
          ))}
        </h1>
        <div className="flex flex-wrap items-center gap-2">
          {busy && <span className="text-[13px] text-muted">{busy}</span>}
          {site && (
            <>
              <button type="button" className="btn btn--quiet" onClick={() => void api.get<string[]>(`/v1/files/versions?folder=${q(site)}`).then(setVersions, (e: ApiError) => setError(e.message))}>
                <History size={16} /> Earlier
              </button>
              <button type="button" className="btn btn--quiet" onClick={() => zipper.current?.click()}>
                Replace with a zip
              </button>
            </>
          )}
          <button type="button" className="btn btn--quiet" onClick={() => setNaming({ value: "" })}>
            New folder
          </button>
          <button type="button" className="btn btn--primary" onClick={() => picker.current?.click()}>
            <Upload size={16} /> Upload
          </button>
        </div>
        <input ref={picker} type="file" multiple hidden onChange={(e) => (upload(e.target.files), (e.target.value = ""))} />
        <input
          ref={zipper}
          type="file"
          accept=".zip"
          hidden
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = "";
            if (f && site) void act("Unpacking…", () => sendFile("POST", `/v1/files/unzip?folder=${q(site)}`, f));
          }}
        />
      </header>

      {error && <p className="mb-4 rounded-xl bg-err-soft px-4 py-3 text-[13.5px] text-err">{error}</p>}

      <div className={over ? "rounded-2xl outline-2 outline-offset-8 outline-accent outline-dashed" : undefined}>
        {rows === null && <p className="text-[13.5px] text-muted">Loading…</p>}
        {rows?.length === 0 && <p className="py-16 text-center text-[14px] text-muted">{at ? "Empty. Drop files here." : "Drop a zip of your website here: it becomes a folder."}</p>}
        <ul>
          {rows?.map((e) => (
            <li key={e.name} className="group flex items-center gap-3 border-b border-line py-1">
              <button type="button" onClick={() => void open(e)} className="flex min-w-0 flex-1 items-center gap-3 py-2 text-left">
                {e.dir ? <Folder size={18} strokeWidth={1.6} className="shrink-0 text-accent" /> : <File size={18} strokeWidth={1.6} className="shrink-0 text-muted" />}
                <span className="truncate text-[14px]">{e.name}</span>
              </button>
              <span className="num w-20 shrink-0 text-right text-[12.5px] text-muted max-sm:hidden">{e.dir ? "" : size(e.size)}</span>
              <span className="num w-24 shrink-0 text-right text-[12.5px] text-muted max-md:hidden">{new Date(e.modified).toLocaleDateString()}</span>
              <span className="flex shrink-0 gap-1 sm:opacity-0 sm:group-focus-within:opacity-100 sm:group-hover:opacity-100">
                {!e.dir && (
                  <button type="button" aria-label={`Download ${e.name}`} className="btn btn--quiet size-8 px-0" onClick={() => void download(e.name)}>
                    <Download size={15} />
                  </button>
                )}
                <button type="button" aria-label={`Rename ${e.name}`} className="btn btn--quiet size-8 px-0" onClick={() => setNaming({ from: e.name, value: e.name })}>
                  <Pencil size={15} />
                </button>
                <button type="button" aria-label={`Delete ${e.name}`} className="btn btn--quiet size-8 px-0 hover:text-err" onClick={() => setRemoving(e)}>
                  <Trash2 size={15} />
                </button>
              </span>
            </li>
          ))}
        </ul>
      </div>

      <Modal open={!!naming} onClose={() => setNaming(null)} title={naming?.from ? "Rename" : "New folder"}>
        <form className="flex items-end gap-2" onSubmit={(e) => (e.preventDefault(), void name())}>
          <div className="field flex-1">
            <label htmlFor="file-name">Name</label>
            <input id="file-name" key={naming?.from ?? "new"} autoFocus className="input" value={naming?.value ?? ""} onChange={(e) => naming && setNaming({ ...naming, value: e.target.value })} />
          </div>
          <button type="submit" className="btn btn--primary">
            {naming?.from ? "Rename" : "Make"}
          </button>
        </form>
      </Modal>

      <Modal
        open={!!removing}
        onClose={() => setRemoving(null)}
        title={`Delete ${removing?.name ?? ""}?`}
        sub={removing?.dir ? "The folder and everything in it. This cannot be undone." : "This cannot be undone."}
      >
        <button
          type="button"
          className="btn btn--primary"
          onClick={async () => {
            if (removing && (await act("Deleting…", () => api.del(`/v1/files?path=${q(join(removing.name))}`)))) setRemoving(null);
          }}
        >
          Delete
        </button>
      </Modal>

      <Modal
        open={!!editing}
        onClose={() => setEditing(null)}
        size="lg"
        title={editing?.path.split("/").pop() ?? ""}
        footer={
          <button type="button" className="btn btn--primary" disabled={!editing || editing.text === editing.was} onClick={() => void save()}>
            Save
          </button>
        }
      >
        <textarea
          aria-label="File contents"
          spellCheck={false}
          className="input h-[52vh] w-full resize-none py-3 font-mono text-[12.5px] leading-relaxed whitespace-pre"
          value={editing?.text ?? ""}
          onChange={(e) => editing && setEditing({ ...editing, text: e.target.value })}
        />
      </Modal>

      <Modal open={!!versions} onClose={() => setVersions(null)} title="Earlier versions" sub="What the folder held before each zip.">
        {versions?.length === 0 && <p className="text-[13.5px] text-muted">None yet.</p>}
        <ul className="flex flex-col">
          {versions?.map((v) => (
            <li key={v} className="flex items-center justify-between gap-3 border-b border-line py-2">
              <span className="num text-[13.5px]">Until {new Date(Number(v)).toLocaleString()}</span>
              <button
                type="button"
                className="btn btn--quiet btn--sm"
                onClick={async () => {
                  if (site && (await act("Restoring…", () => api.post("/v1/files/restore", { folder: site, version: v })))) setVersions(null);
                }}
              >
                Bring back
              </button>
            </li>
          ))}
        </ul>
      </Modal>
    </div>
  );
}
