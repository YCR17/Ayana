"use client";

import { useState } from "react";
import { NewSiteForm } from "./new-domain-form";

export default function NewSitePage() {
  // Next keeps this page alive (hidden) after you leave it, so a form that was just submitted
  // would come back filled in and busy. A new key after each site added starts it fresh; a
  // draft you walked away from without adding stays.
  const [round, setRound] = useState(0);
  return <NewSiteForm key={round} onAdded={() => setRound((r) => r + 1)} />;
}
