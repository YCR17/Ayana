"use client";

import { Card, Facts, FromEngine, SystemGate } from "@/components/settings/card";
import { useSystem } from "@/lib/system";

export default function StorageSettingsPage() {
  const { data: s, error, live } = useSystem();
  return (
    <Card id="storage" title="Storage" hint="Lite mode: everything lives on this machine.">
      <SystemGate error={error} ready={!!s}>
        {s && (
          <>
            <Facts
              rows={[
                { label: "Database (SQLite, WAL)", value: s.config.db, flag: "-db" },
                { label: "Certificates and ACME accounts", value: s.config.data, flag: "-data" },
                { label: "Requests kept in memory", value: s.config.buffer.toLocaleString(), flag: "-buffer" },
                {
                  label: "GeoIP databases",
                  value: [s.config.geoip_country && "Country", s.config.geoip_asn && "Network (ASN)"].filter(Boolean).join(", ") || "None loaded",
                  flag: "-geoip-country, -geoip-asn",
                },
              ]}
            />
            <p className="text-[13px] text-muted">Cluster mode (PostgreSQL, Redis, ClickHouse shared by several edges) is not built yet.</p>
            <FromEngine live={live} />
          </>
        )}
      </SystemGate>
    </Card>
  );
}
