"use client";

import { Link } from "@/lib/nav";
import { Card, Facts, FromEngine, SystemGate } from "@/components/settings/card";
import { useSystem } from "@/lib/system";

export default function RoutingSettingsPage() {
  const { data: s, error, live } = useSystem();
  return (
    <Card id="routing" title="Routing" hint="The waits every route shares. Drain time, retries and the breaker are set per route, in Topology.">
      <SystemGate error={error} ready={!!s}>
        {s && (
          <>
            <Facts
              cols={3}
              rows={[
                { label: "Connect to a service", value: `${s.limits.connect_s} s` },
                { label: "Wait for its first byte", value: `${s.limits.first_byte_s} s` },
                { label: "Keep idle connections", value: `${s.limits.idle_s} s` },
                { label: "Through a local tunnel", value: `${s.limits.tunnel_request_s} s` },
                { label: "Let requests finish on stop", value: `${s.limits.shutdown_s} s` },
                { label: "Requests kept for inspection", value: s.config.buffer.toLocaleString(), flag: "-buffer" },
              ]}
            />
            <p className="text-[13px] text-muted">
              Fixed in this version.{" "}
              <Link href="/topology" className="underline underline-offset-2 hover:text-ink">
                Open Topology
              </Link>{" "}
              to change a route’s drain, retries or breaker.
            </p>
            {!live && <FromEngine live={live} />}
          </>
        )}
      </SystemGate>
    </Card>
  );
}
