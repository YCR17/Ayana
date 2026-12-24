"use client";

import { Link } from "@/lib/nav";
import { Card } from "@/components/settings/card";

export default function AlertSettingsPage() {
  return (
    <Card id="alerts" title="Alerts" hint="Email or webhook when something needs a person.">
      <p className="text-[14px]">
        Alerts are set per site: add an Alert step in{" "}
        <Link href="/topology" className="underline underline-offset-2 hover:text-ink">
          Topology
        </Link>
        . It writes to Telegram, Discord or a webhook when answers fail or the service is unreachable.
      </p>
      <p className="text-[13px] text-muted">
        Failing health checks and open breakers also show on the{" "}
        <Link href="/" className="underline underline-offset-2 hover:text-ink">
          Overview
        </Link>
        , and every change is on the timeline.
      </p>
    </Card>
  );
}
