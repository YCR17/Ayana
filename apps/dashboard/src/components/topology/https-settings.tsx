"use client";

import { useState } from "react";
import { RotateCw } from "lucide-react";
import type { PipelineConfig } from "@/lib/types";
import type { ApiCertStatus } from "@/lib/api-types";
import { api, apiEnabled, API_URL, type ApiError } from "@/lib/api";
import { useEdgeData } from "@/lib/edge-data";
import { cn } from "@/lib/format";
import { Choice, Group, ToggleRow } from "@/components/ui/form-bits";

export type TlsSettings = Pick<PipelineConfig["tls"], "force_https" | "hsts" | "min_version" | "http3">;

const HOUR = 3_600_000;

/** How long a certificate still lasts. The local CA's last hours, a public CA's months. */
function timeLeft(notAfter: string): string {
  const ms = new Date(notAfter).getTime() - Date.now();
  if (ms <= 0) return "Ran out";
  const days = Math.floor(ms / (24 * HOUR));
  if (days >= 2) return `${days} days left`;
  return ms >= 2 * HOUR ? `${Math.floor(ms / HOUR)} hours left` : "Under 2 hours left";
}

const words: Record<ApiCertStatus["status"], string> = { active: "Valid", pending: "Being issued", error: "Failed", expired: "Expired", none: "No certificate", off: "HTTPS is off on this edge" };

/** The certificate the edge really holds for the site, and a button to get a new one now. */
function Certificate({ siteId, tunnel, off, readOnly }: { siteId: string; tunnel: boolean; off?: boolean; readOnly?: boolean }) {
  const certs = useEdgeData((s) => s.certs);
  const c = certs?.certificates.find((x) => x.site_id === siteId);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);

  const renew = async () => {
    setBusy(true);
    setResult(null);
    try {
      await api.post(`/v1/domains/${encodeURIComponent(siteId)}/certificate/renew`);
      await useEdgeData.getState().refresh();
      setResult({ ok: true, text: "The new certificate is in use." });
    } catch (e) {
      setResult({ ok: false, text: (e as ApiError).message });
    }
    setBusy(false);
  };

  const local = !!c?.issuer?.includes("Ayana") || c?.mode === "internal";
  const renewable = !off && !!c && c.status !== "off" && ["auto", "internal", "wildcard"].includes(c.mode);
  const word = !apiEnabled ? "Sample data" : off ? "Not in use" : tunnel && (!c || c.status === "none") ? "The tunnel’s" : c ? words[c.status] : "No certificate yet";
  const note = !apiEnabled
    ? "Connect the dashboard to an edge to see the real certificate."
    : off
      ? "The step is off or not connected, so this site is plain HTTP."
      : c?.status === "off"
      ? c.error
      : c?.not_after
        ? `${timeLeft(c.not_after)}${c.mode === "upload" ? " · upload a new one before then" : " · renews itself"}`
        : tunnel
          ? "The tunnel does HTTPS. The settings below still apply."
          : c?.status === "pending"
            ? "The edge is asking for it now."
            : "Apply your changes to get one.";
  const problem = off ? "" : certs?.error || (c?.status !== "off" ? c?.error : "");

  return (
    <Group title="Certificate">
      <div className="tile !p-4">
        <div className="flex items-baseline justify-between gap-3">
          <span className={cn("font-medium", (c?.status === "error" || c?.status === "expired") && "text-err")}>{word}</span>
          {c?.issuer && <span className="truncate text-[13px] text-muted">{c.issuer}</span>}
        </div>
        {note && <p className="mt-2 text-[13px] text-muted">{note}</p>}
        {problem && <p className="mt-2 text-[13px] break-words text-err">{problem}</p>}
        {c?.status === "active" && local && (
          <a href={`${API_URL}/v1/tls/local-ca`} className="link mt-2 inline-block text-[13px] text-accent">
            Download Ayana’s CA to trust it
          </a>
        )}
      </div>
      {renewable && !readOnly && (
        <>
          <button type="button" className="btn btn--secondary self-start" onClick={renew} disabled={busy} aria-busy={busy}>
            <RotateCw size={15} className={cn(busy && "animate-spin")} /> {busy ? "Renewing…" : "Renew now"}
          </button>
          {result && <p className={cn("text-[13px] break-words", result.ok ? "text-ok" : "text-err")}>{result.text}</p>}
          {!local && <p className="text-[12.5px] text-muted">Public certificate authorities allow only a few new certificates a week for one name.</p>}
        </>
      )}
    </Group>
  );
}

/** Everything about a site's HTTPS: its HTTPS step on the map and its page show the same. */
export function HttpsSettings({
  siteId,
  tunnel,
  tls,
  off,
  readOnly,
  onChange,
}: {
  siteId: string;
  tunnel: boolean;
  tls: TlsSettings;
  /** the HTTPS step is switched off or not cabled in */
  off?: boolean;
  readOnly?: boolean;
  onChange: (patch: Partial<TlsSettings>, note: string) => void;
}) {
  const set = (patch: Partial<TlsSettings>, note: string) => !readOnly && onChange(patch, note);
  return (
    <>
      <Certificate siteId={siteId} tunnel={tunnel} off={off} readOnly={readOnly} />
      <Group title="Connections">
        <ToggleRow label="Send HTTP to HTTPS" hint="Visitors on http:// get a 308 redirect." checked={tls.force_https} onChange={(v) => set({ force_https: v }, `HTTPS redirect ${v ? "on" : "off"}`)} />
        <ToggleRow label="HSTS" hint="Browsers remember to use HTTPS for a year." checked={tls.hsts} onChange={(v) => set({ hsts: v }, `HSTS ${v ? "on" : "off"}`)} />
        <ToggleRow label="HTTP/3" hint="Faster on mobile networks." checked={tls.http3} onChange={(v) => set({ http3: v }, `HTTP/3 ${v ? "on" : "off"}`)} />
        <Choice
          label="Oldest TLS version allowed"
          value={tls.min_version}
          options={[
            { value: "1.2", label: "TLS 1.2", hint: "Works with older devices" },
            { value: "1.3", label: "TLS 1.3", hint: "Modern browsers only" },
          ]}
          onChange={(v) => set({ min_version: v }, `Minimum TLS → ${v}`)}
        />
      </Group>
    </>
  );
}
