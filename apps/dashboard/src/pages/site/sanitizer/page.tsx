"use client";

import { SanitizerEditor } from "./sanitizer-editor";
import { useCurrentDomain } from "../domain-frame";

export default function SanitizerPage() {
  const d = useCurrentDomain();
  // Keyed by site only: saving makes a new version, and the editor must not reset (and lose
  // its "Saved" note) when that version arrives.
  return <SanitizerEditor key={d.id} domain={d} />;
}
