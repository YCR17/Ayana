"use client";

import { useState } from "react";
import { Link } from "@/lib/nav";
import { Download, Upload } from "lucide-react";
import { downloadText, toYaml } from "@/lib/download";
import { downloadBackup } from "@/lib/edge-ops";
import type { ApiBackup } from "@/lib/api-types";
import { Card } from "@/components/settings/card";

export default function BackupSettingsPage() {
  const [notice, setNotice] = useState<string | null>(null);
  const [working, setWorking] = useState<"json" | "yaml" | null>(null);
  return (
    <Card id="backups" title="Backups and config as code" hint="Every change to any site or service is already kept on the edge timeline. Restore, roll back and snapshots live in Topology → History.">
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          className="btn btn--primary"
          disabled={working !== null}
          aria-busy={working === "json"}
          onClick={() => {
            setWorking("json");
            void downloadBackup()
              .then(({ name, text }) => (downloadText(name, text), setNotice(`Saved ${name}`)))
              .catch((e: Error) => setNotice(e.message))
              .finally(() => setWorking(null));
          }}
        >
          {working === "json" ? null : <Download size={15} />} Download backup
        </button>
        <button
          type="button"
          className="btn btn--secondary"
          disabled={working !== null}
          aria-busy={working === "yaml"}
          onClick={() => {
            setWorking("yaml");
            void downloadBackup()
              .then(({ name, text }) => {
                const b = JSON.parse(text) as ApiBackup;
                downloadText(name.replace(/\.json$/, ".yaml"), toYaml({ version: 1, sites: b.state.sites, services: b.state.services }) + "\n", "application/yaml");
              })
              .catch((e: Error) => setNotice(e.message))
              .finally(() => setWorking(null));
          }}
        >
          {working === "yaml" ? null : <Download size={15} />} Export as YAML
        </button>
        <Link href="/topology?history=1" className="btn btn--secondary">
          <Upload size={15} /> Restore or roll back
        </Link>
      </div>
      {notice && <p className="text-[13.5px] text-ok">{notice}</p>}
    </Card>
  );
}
