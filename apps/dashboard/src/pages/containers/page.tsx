import { Navigate } from "react-router-dom";
import { features } from "@/lib/features";
import { ContainersView } from "./containers-view";

export default function ContainersPage() {
  // Docker discovery is hidden for now (lib/features.ts); its page is kept, not deleted.
  if (!features.docker) return <Navigate to="/services" replace />;
  return <ContainersView />;
}
