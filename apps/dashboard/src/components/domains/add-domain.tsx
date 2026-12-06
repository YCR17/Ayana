import { Link } from "@/lib/nav";
import { Plus } from "lucide-react";

export function AddDomainButton() {
  return (
    <Link href="/sites/new" className="btn btn--primary">
      <Plus size={16} /> Add site
    </Link>
  );
}
