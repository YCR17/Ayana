"use client";

import { useState } from "react";
import type { ApiCert, ApiDomain } from "@/lib/api-types";
import type { ApiError } from "@/lib/api";
import { addressKind, addressWord, isPublicName, siteName } from "@/lib/site-address";
import { ChipInput, Choice } from "@/components/ui/form-bits";
import { Modal } from "@/components/ui/modal";
import { AccessPicker } from "@/components/sites/access-picker";
import { guardsAsSteps, httpsOn } from "@/components/edge-topology/model";

type CertMode = "auto" | "internal" | "wildcard" | "upload";

const adding = "Write a domain, *.wildcard, an IP or host:port, like shop.example.com or 10.0.0.5:8080";

/**
 * What a site is, after it was added: its addresses, how visitors reach it, the page it shows
 * with no route, and its certificate while it has HTTPS. Routes and steps stay on the map.
 * Mount it only while open, so it starts from the site as it is then.
 */
export function EditSite({
  site,
  others,
  onClose,
  onSave,
  sub,
  saveWord = "Save",
}: {
  site: ApiDomain;
  /** every other site, to refuse an address one of them already has */
  others: ApiDomain[];
  onClose: () => void;
  onSave: (next: ApiDomain) => void | Promise<void>;
  sub?: string;
  saveWord?: string;
}) {
  const [hostText, setHost] = useState(site.host);
  const [aliases, setAliases] = useState(site.aliases ?? []);
  const [access, setAccess] = useState(site.access ?? "direct");
  const [page, setPage] = useState(site.placeholder?.kind ?? "soon");
  const [url, setUrl] = useState(site.placeholder?.url ?? "");
  const [picked, setPicked] = useState(site.cert.mode);
  const [certPem, setCertPem] = useState("");
  const [keyPem, setKeyPem] = useState("");
  const [token, setToken] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const host = hostText.trim().toLowerCase();
  const kind = addressKind(host);
  const publicName = isPublicName(host);
  const secure = httpsOn(guardsAsSteps(site));
  // Behind a tunnel the certificate is the tunnel's; without HTTPS there is none to choose.
  const showCert = secure && access !== "tunnel";
  const modes: { value: CertMode; label: string; hint: string }[] = [
    ...(kind === "wildcard" ? [] : [{ value: "auto" as const, label: "Automatic", hint: publicName ? "Let’s Encrypt" : "Ayana’s own CA" }]),
    ...(kind !== "wildcard" && publicName ? [{ value: "internal" as const, label: "Ayana’s CA", hint: "For testing" }] : []),
    ...(publicName ? [{ value: "wildcard" as const, label: "Wildcard", hint: "Cloudflare DNS" }] : []),
    { value: "upload" as const, label: "My own", hint: "Paste PEM files" },
  ];
  const mode: CertMode = modes.find((m) => m.value === picked)?.value ?? modes[0].value;
  // A stored key or token is never sent back: left empty, the edge keeps it.
  const hasPair = site.cert.mode === "upload" && !!site.cert.has_key;
  const hasToken = site.cert.mode === "wildcard" && !!site.cert.has_token;

  const problem = (): string | null => {
    if (!kind) return adding;
    for (const a of [host, ...aliases]) {
      const owner = others.find((s) => s.host === a || s.aliases?.includes(a));
      if (owner) return `${a} is already used by ${siteName(owner.host)}`;
    }
    if (page === "redirect" && !/^https?:\/\/\S+/i.test(url.trim())) return "Write the full address to send visitors to, like https://example.com";
    if (showCert && mode === "wildcard" && !hasToken && !token.trim()) return "Paste a Cloudflare API token so Ayana can prove the domain is yours";
    if (showCert && mode === "upload" && (!hasPair || certPem.trim() || keyPem.trim()) && !(certPem.includes("BEGIN CERTIFICATE") && /BEGIN (\w+ )?PRIVATE KEY/.test(keyPem)))
      return "Paste both the certificate and its private key, as PEM text";
    return null;
  };

  const cert = (): ApiCert => {
    // Moved behind a tunnel: the tunnel does HTTPS now.
    if (access === "tunnel" && site.access !== "tunnel") return { mode: "none" };
    if (showCert) {
      if (mode === "upload") return certPem.trim() ? { mode, cert_pem: certPem.trim(), key_pem: keyPem.trim() } : { mode, cert_pem: site.cert.cert_pem };
      if (mode === "wildcard") return { mode, dns_provider: "cloudflare", ...(token.trim() ? { dns_token: token.trim() } : {}) };
      return { mode };
    }
    // No HTTPS and a new address: a certificate chosen for the old one would be refused.
    return !secure && host !== site.host ? { mode: "none" } : site.cert;
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const wrong = problem();
    if (wrong) return setError(wrong);
    setError(null);
    setBusy(true);
    try {
      await onSave({
        ...site,
        host,
        aliases: aliases.filter((a) => a !== host),
        access,
        placeholder: { kind: page, ...(page === "redirect" ? { url: url.trim() } : {}) },
        cert: cert(),
      });
      onClose();
    } catch (e) {
      const err = e as ApiError;
      setError(err.problems?.length ? err.problems.map((p) => p.message).join(" · ") : err.message);
      setBusy(false);
    }
  };

  return (
    <Modal
      open
      onClose={onClose}
      title={`Edit ${site.host}`}
      sub={sub}
      footer={
        <div className="flex flex-col gap-2">
          {error && <p className="text-[13px] text-err">{error}</p>}
          <div className="flex gap-2">
            <button type="submit" form="edit-site" className="btn btn--primary" disabled={busy}>
              {saveWord}
            </button>
            <button type="button" className="btn btn--quiet" onClick={onClose}>
              Cancel
            </button>
          </div>
        </div>
      }
    >
      <form id="edit-site" onSubmit={(e) => void submit(e)} noValidate className="flex flex-col gap-6">
        <div className="field">
          <label htmlFor="edit-host">Address</label>
          <div className="relative">
            <input id="edit-host" className="input pr-32" autoComplete="off" value={hostText} aria-invalid={!kind} onChange={(e) => (setHost(e.target.value), setError(null))} />
            {kind && <span className="absolute top-1/2 right-2 -translate-y-1/2 rounded-md bg-surface-2 px-2 py-1 text-[12px] text-ink-2">{addressWord[kind]}</span>}
          </div>
          {kind && host !== site.host && <p className="text-[12.5px] text-muted">Point the DNS or tunnel for the new address here. {site.host} stops being answered.</p>}
        </div>
        <ChipInput
          id="edit-aliases"
          label="Other addresses for the same site"
          values={aliases}
          onChange={(v) => (setAliases(v), setError(null))}
          placeholder="www.shop.example.com"
          normalize={(v) => v.trim().toLowerCase()}
          validate={(v) => (addressKind(v) ? null : "Write a domain, an IP or host:port")}
        />
        <div className="field">
          <span className="field-label">How traffic reaches Ayana</span>
          <AccessPicker value={access} onChange={setAccess} />
          {access === "tunnel" && site.access !== "tunnel" && site.cert.mode !== "none" && <p className="text-[12.5px] text-muted">The tunnel does HTTPS, so the certificate kept here is dropped.</p>}
        </div>
        {showCert && (
          <>
            <Choice<CertMode> label="Certificate" value={mode} options={modes} onChange={(v) => (setPicked(v), setError(null))} />
            {mode === "wildcard" && (
              <div className="field">
                <label htmlFor="edit-token">Cloudflare API token</label>
                <input id="edit-token" type="password" className="input" autoComplete="off" value={token} placeholder={hasToken ? "Leave empty to keep the stored one" : "Zone · DNS · Edit for this domain"} onChange={(e) => (setToken(e.target.value), setError(null))} />
              </div>
            )}
            {mode === "upload" && (
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="field">
                  <label htmlFor="edit-cert">Certificate (PEM)</label>
                  <textarea id="edit-cert" rows={4} className="input h-auto resize-none py-2 font-mono text-[12px]" value={certPem} placeholder={hasPair ? "Leave empty to keep it" : "-----BEGIN CERTIFICATE-----"} onChange={(e) => (setCertPem(e.target.value), setError(null))} />
                </div>
                <div className="field">
                  <label htmlFor="edit-key">Private key (PEM)</label>
                  <textarea id="edit-key" rows={4} className="input h-auto resize-none py-2 font-mono text-[12px]" value={keyPem} placeholder={hasPair ? "Leave empty to keep it" : "-----BEGIN PRIVATE KEY-----"} onChange={(e) => (setKeyPem(e.target.value), setError(null))} />
                </div>
              </div>
            )}
          </>
        )}
        <Choice
          label="While it has no route, visitors see"
          value={page}
          onChange={(v) => (setPage(v), setError(null))}
          options={[
            { value: "soon", label: "Coming soon page" },
            { value: "404", label: "Not found" },
            { value: "redirect", label: "A redirect" },
          ]}
        />
        {page === "redirect" && (
          <div className="field">
            <label htmlFor="edit-redirect">Send them to</label>
            <input id="edit-redirect" type="url" className="input" placeholder="https://example.com" value={url} onChange={(e) => (setUrl(e.target.value), setError(null))} />
          </div>
        )}
      </form>
    </Modal>
  );
}
