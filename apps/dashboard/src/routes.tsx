import type { ComponentType } from "react";
import { createBrowserRouter, Navigate, type RouteObject } from "react-router-dom";
import { Root } from "./root";
import { RouteError } from "./pages/route-error";

/** A page that downloads when it is first opened, so the first screen stays light. */
const page = (load: () => Promise<{ default: ComponentType }>): Pick<RouteObject, "lazy"> => ({
  lazy: async () => ({ Component: (await load()).default }),
});

export const router = createBrowserRouter([
  {
    Component: Root,
    ErrorBoundary: RouteError,
    // Shown for the moment before the first page is ready.
    HydrateFallback: () => (
      <div aria-busy="true" className="grid min-h-screen place-items-center">
        <span className="spinner" role="status" aria-label="Loading" />
      </div>
    ),
    children: [
      { index: true, ...page(() => import("./pages/overview")) },
      { path: "topology", ...page(() => import("./pages/topology/page")) },
      { path: "login", ...page(() => import("./pages/login/page")) },
      { path: "profile", ...page(() => import("./pages/profile/page")) },
      { path: "tunnels", ...page(() => import("./pages/tunnels/page")) },
      { path: "files", ...page(() => import("./pages/files/page")) },
      { path: "containers", ...page(() => import("./pages/containers/page")) },
      {
        path: "services",
        children: [
          { index: true, ...page(() => import("./pages/services/page")) },
          { path: "new", ...page(() => import("./pages/services/new/page")) },
        ],
      },
      {
        path: "settings",
        ...page(() => import("./pages/settings/layout")),
        children: [
          { index: true, element: <Navigate to="/settings/general" replace /> },
          { path: "general", ...page(() => import("./pages/settings/general/page")) },
          { path: "users", ...page(() => import("./pages/settings/users/page")) },
          { path: "alerts", ...page(() => import("./pages/settings/alerts/page")) },
          { path: "certificates", ...page(() => import("./pages/settings/certificates/page")) },
          { path: "routing", ...page(() => import("./pages/settings/routing/page")) },
          { path: "storage", ...page(() => import("./pages/settings/storage/page")) },
          { path: "backups", ...page(() => import("./pages/settings/backups/page")) },
        ],
      },
      {
        path: "sites",
        children: [
          { index: true, ...page(() => import("./pages/sites/page")) },
          { path: "new", ...page(() => import("./pages/sites/new/page")) },
          {
            path: ":id",
            ...page(() => import("./pages/site/layout")),
            children: [
              { index: true, ...page(() => import("./pages/site/page")) },
              { path: "requests", ...page(() => import("./pages/site/requests/page")) },
              { path: "security", ...page(() => import("./pages/site/security/page")) },
              { path: "sanitizer", ...page(() => import("./pages/site/sanitizer/page")) },
              { path: "history", ...page(() => import("./pages/site/history/page")) },
            ],
          },
        ],
      },
      { path: "*", ...page(() => import("./pages/not-found")) },
    ],
  },
]);
