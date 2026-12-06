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

export default defineConfig({
  plugins: [react(), tailwindcss(), keepFolder()],
  resolve: {
    alias: { "@": path.resolve(import.meta.dirname, "src") },
  },
  // Same port as before. host: true so http://127.0.0.1:3000 works as well as localhost.
  server: { port: 3000, host: true },
  build: {
    outDir,
    emptyOutDir: true,
    // React Flow and the Topology map are one heavy chunk on purpose: it loads with that page.
    chunkSizeWarningLimit: 900,
  },
});
