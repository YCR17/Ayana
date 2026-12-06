import { Suspense } from "react";
import { ServicesView } from "./services-view";

export default function ServicesPage() {
  return (
    <Suspense fallback={<div className="page" />}>
      <ServicesView />
    </Suspense>
  );
}
