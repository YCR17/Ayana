import { Outlet, useParams } from "react-router-dom";
import { DomainFrame } from "./domain-frame";

/** Every page of one site: the site comes from the URL (/sites/:id), the tab from what follows. */
export default function SiteLayout() {
  const { id = "" } = useParams();
  return (
    <DomainFrame id={id}>
      <Outlet />
    </DomainFrame>
  );
}
