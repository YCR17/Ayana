import { useNavigation } from "react-router-dom";

/**
 * A thin line across the top of the screen while the next page is on its way: a page downloads
 * the first time it is opened, and the one on screen stays until it is ready. The line holds
 * back for the first moments (see .nav-progress), so a page that is there at once shows nothing.
 */
export function NavProgress() {
  const { state } = useNavigation();
  if (state === "idle") return null;
  return <div role="progressbar" aria-label="Loading the page" className="nav-progress" />;
}
