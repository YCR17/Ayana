import path from "node:path";
import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // The Docker image (deploy/docker/dashboard.Dockerfile) runs a standalone server; the
  // monorepo root is where its traced node_modules come from.
  ...(process.env.NEXT_OUTPUT === "standalone" ? { output: "standalone" as const, outputFileTracingRoot: path.resolve(process.cwd(), "../..") } : {}),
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
