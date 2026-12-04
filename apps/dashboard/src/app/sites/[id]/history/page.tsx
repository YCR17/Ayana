"use client";

import { SnapshotsView } from "./snapshots-view";
import { useCurrentDomain } from "../domain-frame";

export default function HistoryPage() {
  const d = useCurrentDomain();
  return <SnapshotsView key={`${d.id}@${d.version ?? 0}`} domain={d} />;
}
