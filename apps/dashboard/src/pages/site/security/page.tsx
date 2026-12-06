"use client";

import { WafView } from "./waf-view";
import { useCurrentDomain } from "../domain-frame";

export default function SecurityPage() {
  const d = useCurrentDomain();
  return <WafView key={d.id} domain={d} />;
}
