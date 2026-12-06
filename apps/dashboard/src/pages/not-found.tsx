import { Link } from "@/lib/nav";

export default function NotFoundPage() {
  return (
    <div className="page">
      <h1 className="text-h1">No such page</h1>
      <p className="mt-2 text-muted">The address does not lead anywhere on this edge.</p>
      <Link href="/" className="btn btn--primary mt-6">
        Overview
      </Link>
    </div>
  );
}
