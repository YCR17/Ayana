import { Outlet, ScrollRestoration } from "react-router-dom";
import { NavProgress } from "@/components/shell/nav-progress";
import { Shell } from "@/components/shell/shell";

/** Every page lives inside this: the skip link, the shell (sidebar, top bar, sign-in gate). */
export function Root() {
  return (
    <>
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-50 focus:rounded-sm focus:bg-ink focus:px-3 focus:py-2 focus:text-white"
      >
        Skip to content
      </a>
      <NavProgress />
      <Shell>
        <Outlet />
      </Shell>
      <ScrollRestoration />
    </>
  );
}
