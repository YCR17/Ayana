import { domains } from "@/lib/mock";
import { DomainFrame } from "./domain-frame";

// Reads the site from the URL; it may block until the edge answers.
export const instant = false;

// Sample ids for builds without the API; live sites render on demand.
export function generateStaticParams() {
  return domains.map((d) => ({ id: d.id }));
}

export default async function SiteLayout({ children, params }: LayoutProps<"/sites/[id]">) {
  const { id } = await params;
  return <DomainFrame id={id}>{children}</DomainFrame>;
}
