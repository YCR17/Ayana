"use client";

import { LiveInspector } from "./live-inspector";
import { useCurrentDomain } from "../domain-frame";

export default function RequestsPage() {
  const d = useCurrentDomain();
  return <LiveInspector key={d.id} host={d.host} domainId={d.id} />;
}
