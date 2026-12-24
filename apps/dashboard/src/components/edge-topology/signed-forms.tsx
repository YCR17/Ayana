import { useState } from "react";

import { api } from "@/lib/api";
import type { ApiNode } from "@/lib/api-types";

type Patch = (patch: Partial<ApiNode>, what: string) => void;

const randomKey = () => {
  const b = new Uint8Array(32);
  crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
};

/** The key a step checks signatures with. It is sent once; the dashboard never gets it back. */
function SecretField({ id, label, node, readOnly, onChange, make }: { id: string; label: string; node: ApiNode; readOnly: boolean; onChange: Patch; make?: boolean }) {
  const [v, setV] = useState("");
  const commit = (s: string) => s && onChange({ secret: s }, "new key");
  return (
    <div className="field">
      <label htmlFor={id}>{node.has_secret || node.secret ? `${label} (empty: keep it)` : label}</label>
      <div className="flex items-center gap-2">
        <input id={id} className="input flex-1" type="password" autoComplete="off" value={v} readOnly={readOnly} onChange={(e) => setV(e.target.value)} onBlur={() => commit(v.trim())} />
        {make && !readOnly && (
          <button type="button" className="btn btn--secondary" onClick={() => (setV(""), commit(randomKey()))}>
            Make one
          </button>
        )}
      </div>
    </div>
  );
}

/** A signed-links step: its key, and links made with it once it is saved. */
export function SignedForm({ siteId, node, f, readOnly, onChange }: { siteId?: string; node: ApiNode; f: string; readOnly: boolean; onChange: Patch }) {
  const [path, setPath] = useState("/");
  const [minutes, setMinutes] = useState(60);
  const [link, setLink] = useState("");
  const [err, setErr] = useState("");
  const saved = !!siteId && siteId !== "loose" && !!node.has_secret && !node.secret;
  const make = async () => {
    setErr("");
    try {
      setLink((await api.post<{ url: string }>(`/v1/domains/${siteId}/steps/${node.id}/link`, { path, minutes })).url);
    } catch (e) {
      setLink("");
      setErr((e as Error).message);
    }
  };
  return (
    <>
      <SecretField id={`${f}-key`} label="Key" node={node} readOnly={readOnly} onChange={onChange} make />
      {node.secret && (
        <p className="text-[12.5px] text-muted">
          Copy it now if your own app will sign links: <span className="font-mono break-all select-all text-ink">{node.secret}</span>
        </p>
      )}
      {saved && (
        <>
          <div className="grid grid-cols-[1fr_auto_auto] items-end gap-2">
            <div className="field">
              <label htmlFor={`${f}-lp`}>Make a link to</label>
              <input id={`${f}-lp`} className="input" value={path} onChange={(e) => setPath(e.target.value)} />
            </div>
            <div className="field">
              <label htmlFor={`${f}-lm`}>Lasts</label>
              <select id={`${f}-lm`} className="input" value={minutes} onChange={(e) => setMinutes(Number(e.target.value))}>
                <option value={10}>10 min</option>
                <option value={60}>1 hour</option>
                <option value={1440}>1 day</option>
                <option value={10080}>7 days</option>
              </select>
            </div>
            <button type="button" className="btn btn--secondary" onClick={make}>
              Make
            </button>
          </div>
          {link && <p className="font-mono text-[12px] break-all select-all">{link}</p>}
          {err && <p className="text-[12.5px] text-err">{err}</p>}
        </>
      )}
      <p className="text-[12.5px] text-muted">{saved ? "Any other address gets a 403." : "Save first; then links can be made here. Any address without a valid signature gets a 403."}</p>
    </>
  );
}

const schemes = [
  { value: "github", label: "GitHub", key: "Webhook secret" },
  { value: "stripe", label: "Stripe", key: "Signing secret (whsec_…)" },
  { value: "midtrans", label: "Midtrans", key: "Server key" },
  { value: "hmac", label: "Other (HMAC-SHA256)", key: "Shared secret" },
] as const;

/** A webhook check: who signs, and with what. */
export function WebhookForm({ node, f, readOnly, onChange }: { node: ApiNode; f: string; readOnly: boolean; onChange: Patch }) {
  const scheme = node.scheme ?? "github";
  const [header, setHeader] = useState(node.signature_header ?? "");
  return (
    <>
      <div className="field">
        <label htmlFor={`${f}-sc`}>Who sends</label>
        <select id={`${f}-sc`} className="input" value={scheme} disabled={readOnly} onChange={(e) => onChange({ scheme: e.target.value as ApiNode["scheme"] }, `webhook from ${e.target.value}`)}>
          {schemes.map((s) => (
            <option key={s.value} value={s.value}>
              {s.label}
            </option>
          ))}
        </select>
      </div>
      {scheme === "hmac" && (
        <div className="field">
          <label htmlFor={`${f}-sh`}>Header with the signature</label>
          <input id={`${f}-sh`} className="input" placeholder="X-Signature" value={header} readOnly={readOnly} onChange={(e) => setHeader(e.target.value)} onBlur={() => header.trim() !== (node.signature_header ?? "") && onChange({ signature_header: header.trim() }, "webhook header")} />
        </div>
      )}
      <SecretField id={`${f}-key`} label={schemes.find((s) => s.value === scheme)!.key} node={node} readOnly={readOnly} onChange={onChange} />
      <p className="text-[12.5px] text-muted">A call that was not signed with it gets a 403 and never reaches the service.</p>
    </>
  );
}
