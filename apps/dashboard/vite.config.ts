import { writeFileSync } from "node:fs";
import path from "node:path";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

// The engine carries the dashboard inside its binary (internal/webui, go:embed), so the build
// goes straight there. A build empties the folder; this puts back the one file that keeps the
// folder in git, so a fresh checkout still compiles without Node.
const outDir = path.resolve(import.meta.dirname, "../../internal/webui/dist");
const keepFolder = (): Plugin => ({
  name: "keep-embed-folder",
  closeBundle() {
    writeFileSync(path.join(outDir, ".gitkeep"), "");
  },
});

// A build is the one that goes into the binary, which calls the address it was loaded from.
// What .env.local says (the address of an engine to develop against, maybe a token) is for
// `pnpm dev` only and must not end up in it. A value given on purpose, in the shell that runs
// the build (VITE_API_URL=https://api.example.com pnpm build), still counts.
const fromShell = (name: string) => (process.env[name] ? JSON.stringify(process.env[name]) : "undefined");

export default defineConfig(({ command }) => ({
  plugins: [react(), tailwindcss(), keepFolder()],
  resolve: {
    alias: { "@": path.resolve(import.meta.dirname, "src") },
  },
  define:
    command === "build"
      ? {
          "import.meta.env.VITE_API_URL": fromShell("VITE_API_URL"),
          "import.meta.env.VITE_API_TOKEN": fromShell("VITE_API_TOKEN"),
          "import.meta.env.VITE_PROXY_ADDR": fromShell("VITE_PROXY_ADDR"),
        }
      : {},
  // Same port as before. host: true so http://127.0.0.1:3000 works as well as localhost.
  server: { port: 3000, host: true },
  build: {
    outDir,
    emptyOutDir: true,
    // React Flow and the Topology map are one heavy chunk on purpose: it loads with that page.
    chunkSizeWarningLimit: 900,
  },
}));
