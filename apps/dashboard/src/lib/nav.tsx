/**
 * Navigation for the dashboard, on React Router. The pages ask for links, the current path and
 * the query string through these names; keeping them here means the router is one import away
 * from every page instead of spread through them.
 */
import { forwardRef, useMemo, type ComponentProps } from "react";
import { Link as RouterLink, useLocation, useNavigate, useSearchParams as useRouterSearchParams } from "react-router-dom";

type LinkProps = Omit<ComponentProps<typeof RouterLink>, "to"> & { href: string };

export const Link = forwardRef<HTMLAnchorElement, LinkProps>(function Link({ href, ...rest }, ref) {
  return <RouterLink ref={ref} to={href} {...rest} />;
});

/** The path of the page, without the query string. */
export const usePathname = () => useLocation().pathname;

/** The query string, read-only. */
export function useSearchParams(): URLSearchParams {
  return useRouterSearchParams()[0];
}

/** Go somewhere from code. `scroll: false` keeps the scroll position (a modal opening, say). */
export function useRouter() {
  const navigate = useNavigate();
  return useMemo(
    () => ({
      push: (href: string) => void navigate(href),
      replace: (href: string, opts?: { scroll?: boolean }) => void navigate(href, { replace: true, preventScrollReset: opts?.scroll === false }),
      back: () => void navigate(-1),
    }),
    [navigate],
  );
}
