import path from "node:path";
import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // The Docker image (deploy/docker/dashboard.Dockerfile) runs a standalone server; the
  // monorepo root is where its traced node_modules come from.
  ...(process.env.NEXT_OUTPUT === "standalone" ? { output: "standalone" as const, outputFileTracingRoot: path.resolve(process.cwd(), "../..") } : {}),
  // With AYANA_API_INTERNAL (the Docker image sets http://ayana:9090), this server passes
  // /edge-api/* to the engine, WebSockets included, so browsers only ever talk to the dashboard
  // (NEXT_PUBLIC_API_URL=/edge-api). Read at build time, like every rewrite.
  async rewrites() {
    const to = (process.env.AYANA_API_INTERNAL ?? "").replace(/\/$/, "");
    return to ? [{ source: "/edge-api/:path*", destination: `${to}/:path*` }] : [];
  },
  devIndicators: { position: "bottom-right" },
  // The dashboard is also opened as 127.0.0.1 in dev; let it load dev chunks and hot reload.
  allowedDevOrigins: ["127.0.0.1"],
  cacheComponents: true,
  partialPrefetching: true,
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
