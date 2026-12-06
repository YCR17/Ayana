"use client";

import { SiteOverview } from "@/components/sites/site-overview";
import { useCurrentDomain } from "./domain-frame";

export default function SitePage() {
  const d = useCurrentDomain();
  // Keyed by site only: newer versions load inside, so unsaved changes are never lost.
  return <SiteOverview key={d.id} domain={d} />;
}
