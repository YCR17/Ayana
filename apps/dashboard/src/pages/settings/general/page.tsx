"use client";

import { Card, Facts, FromEngine, SystemGate } from "@/components/settings/card";
import { uptime, useSystem } from "@/lib/system";

export default function GeneralSettingsPage() {
  const { data: s, error, live } = useSystem();
  return (
    <Card id="general" title="General" hint="This edge, as it is running now.">
      <SystemGate error={error} ready={!!s}>
        {s && (
          <>
            <Facts
              cols={3}
              rows={[
                { label: "Version", value: s.commit ? `${s.version} · ${s.commit}` : s.version },
                { label: "Up for", value: uptime(s.uptime_s) },
                { label: "Machine", value: s.hostname || "unknown" },
                { label: "Runs on", value: `${s.os}, ${s.go}` },
                { label: "Sites", value: s.sites },
                { label: "Services", value: s.services },
              ]}
            />
            <Facts
              rows={[
                {
                  label: "Public address",
                  value: s.config.public_ips.length ? s.config.public_ips.join(", ") : "None found on this machine (behind NAT or a tunnel)",
                  flag: "-public-ip",
                },
                { label: "Visitors connect on", value: [s.config.http && `HTTP ${s.config.http}`, s.config.https && `HTTPS ${s.config.https}`].filter(Boolean).join(" · "), flag: "-proxy, -https" },
                { label: "Dashboard API", value: s.config.admin, flag: "-admin" },
                { label: "Allowed dashboard origins", value: s.config.origins.join(", ") || "none", flag: "-origins" },
                { label: "Trusted proxies", value: s.config.trusted_proxies.join(", ") || "none", flag: "-trusted-proxies" },
                { label: "Master key", value: s.master_key ? "Set (AYANA_TOKEN)" : "Not set; people sign in", flag: "AYANA_TOKEN" },
              ]}
            />
            <FromEngine live={live} />
          </>
        )}
      </SystemGate>
    </Card>
  );
}
