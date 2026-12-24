import { useEffect, useState } from "react";

import { api, apiEnabled } from "@/lib/api";
import type { ApiNode } from "@/lib/api-types";
import { Link } from "@/lib/nav";

/** A static files step: which folder of the file manager it serves. */
export function StaticForm({ node, f, readOnly, onChange }: { node: ApiNode; f: string; readOnly: boolean; onChange: (patch: Partial<ApiNode>, what: string) => void }) {
  const [folders, setFolders] = useState<string[]>([]);
  useEffect(() => {
    if (apiEnabled) void api.get<{ name: string; dir: boolean }[]>("/v1/files").then((es) => setFolders(es.filter((e) => e.dir && !e.name.startsWith(".")).map((e) => e.name)), () => {});
  }, []);
  const all = node.folder && !folders.includes(node.folder) ? [node.folder, ...folders] : folders;
  return (
    <>
      <div className="field">
        <label htmlFor={`${f}-dir`}>Folder</label>
        <select id={`${f}-dir`} className="input" value={node.folder ?? ""} disabled={readOnly} onChange={(e) => onChange({ folder: e.target.value }, `files from ${e.target.value}`)}>
          <option value="" disabled>
            {folders.length ? "Pick a folder" : "No folders yet"}
          </option>
          {all.map((d) => (
            <option key={d} value={d}>
              {d}
            </option>
          ))}
        </select>
      </div>
      <label className="flex items-start gap-2.5 text-[13px]">
        <input type="checkbox" className="mt-1" checked={!!node.spa} disabled={readOnly} onChange={(e) => onChange({ spa: e.target.checked || undefined }, `single-page app ${e.target.checked ? "on" : "off"}`)} />
        <span>
          Single-page app
          <span className="block text-muted">Addresses with no file of their own get index.html (React, Vue)</span>
        </span>
      </label>
      <p className="text-[12.5px] text-muted">
        Upload and edit in{" "}
        <Link href={node.folder ? `/files?path=${encodeURIComponent(node.folder)}` : "/files"} className="underline underline-offset-2">
          Files
        </Link>
        . A new upload is live at once, without saving here.
      </p>
    </>
  );
}
