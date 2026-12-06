"use client";

import { Link } from "@/lib/nav";
import { Card } from "@/components/settings/card";

export default function AlertSettingsPage() {
  return (
    <Card id="alerts" title="Alerts" hint="Email or webhook when something needs a person.">
      <p className="text-[14px]">The edge does not send alerts yet, so there is nothing to set here.</p>
      <p className="text-[13px] text-muted">
        Until it does, failing health checks, open breakers and errors show on the{" "}
        <Link href="/" className="underline underline-offset-2 hover:text-ink">
          Overview
        </Link>{" "}
        and in{" "}
        <Link href="/topology" className="underline underline-offset-2 hover:text-ink">
          Topology
        </Link>
        , and every change is on the timeline.
      </p>
    </Card>
  );
}
