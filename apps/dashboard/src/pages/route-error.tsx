import { useRouteError } from "react-router-dom";

/**
 * Shown when a page fails to load or to draw. The usual cause: Ayana was updated while this tab
 * was open, and the files the old page asks for are gone. Reloading fetches the new ones.
 */
export function RouteError() {
  const error = useRouteError();
  const detail = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return (
    <div className="grid min-h-screen place-items-center px-6">
      <div className="flex max-w-md flex-col items-start gap-4">
        <h1 className="text-h1">This page did not load</h1>
        <p className="text-[14.5px] text-muted">Ayana may have been updated while this tab was open. Reload to get the new version.</p>
        {detail && <p className="font-mono text-[11.5px] break-all text-faint">{detail}</p>}
        <button type="button" className="btn btn--primary h-11" onClick={() => window.location.reload()}>
          Reload
        </button>
      </div>
    </div>
  );
}
