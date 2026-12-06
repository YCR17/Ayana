import { Suspense } from "react";
import { TopologyView } from "@/components/edge-topology/topology-view";

export default function TopologyPage() {
  // ?site=<id> focuses one site; reading it needs a Suspense boundary.
  return (
    <Suspense fallback={<div className="h-[calc(100vh-var(--topbar))] animate-pulse bg-surface" />}>
      <TopologyView />
    </Suspense>
  );
}
