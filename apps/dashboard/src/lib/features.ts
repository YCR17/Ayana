/**
 * Feature flags. Hidden features keep their code; flip a flag to bring one back.
 *
 * docker: Docker discovery (Containers page, "A container" in menus, container CPU on the
 * overview). Off: upstreams are Services the operator types in by hand, so the dashboard
 * works the same whether a backend runs in Docker, on a VM, on bare metal or elsewhere.
 */
export const features = {
  docker: false,
} as const;
