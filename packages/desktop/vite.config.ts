import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { resolve } from "node:path";
import { rendererManualChunks } from "./vite-chunks";

/**
 * Renderer-only Vite config. main + preload are built by esbuild (see
 * scripts/dev.ts and scripts/build.ts).
 *
 * The renderer is intentionally a "thin client": it does NOT import any
 * codeshell source. All Engine / AgentServer / AgentClient logic stays
 * in the main process. Renderer talks to main only through the
 * `window.codeShell.*` surface exposed by preload (see preload/index.ts).
 *
 * This avoids the whole "node:events / node:fs in a browser bundle"
 * problem entirely — the renderer bundle is just React + the renderer
 * source we own, no transitive Node dependencies at all.
 */
export default defineConfig({
  root: resolve(__dirname, "src/renderer"),
  base: "./",
  publicDir: false,
  server: {
    // Pick a port unlikely to collide with other vite projects (default 5173
    // gets crowded fast). dev.ts hard-codes the same port.
    port: 5273,
    strictPort: true,
  },
  build: {
    outDir: resolve(__dirname, "out/renderer"),
    emptyOutDir: true,
    // Vendor families are split below; keep the remaining application-shell
    // chunk under an explicit 1 MB budget instead of Vite's generic 500 kB.
    chunkSizeWarningLimit: 1_000,
    rollupOptions: {
      input: {
        main: resolve(__dirname, "src/renderer/index.html"),
        "mimi-companion": resolve(__dirname, "src/renderer/mimi-companion.html"),
      },
      output: { manualChunks: rendererManualChunks },
    },
  },
  plugins: [react(), tailwindcss()],
  // Pierre's highlight worker lazy-loads grammars, so it needs a module worker
  // (see code-view/PierreWorkerPool.tsx); IIFE workers cannot code-split.
  worker: { format: "es" },
  // Pre-bundle every installed Radix package (+ lucide) at server start.
  // Without this, the FIRST import of a not-yet-used package mid-session
  // (e.g. adding a new shadcn component while dev is running) triggers a
  // re-optimize that bumps the deps-cache version — already-open windows
  // keep requesting the old `?v=` hash and hit
  // `504 (Outdated Optimize Dep)` until a full reload.
  optimizeDeps: {
    include: [
      "@radix-ui/react-dialog",
      "@radix-ui/react-dropdown-menu",
      "@radix-ui/react-label",
      "@radix-ui/react-scroll-area",
      "@radix-ui/react-select",
      "@radix-ui/react-separator",
      "@radix-ui/react-slot",
      "@radix-ui/react-switch",
      "@radix-ui/react-tabs",
      "@radix-ui/react-tooltip",
      "lucide-react",
    ],
  },
  resolve: {
    alias: {
      "@renderer": resolve(__dirname, "src/renderer"),
      "@": resolve(__dirname, "src/renderer"),
      // Workspace TS source package (web client logic layer): bundle straight
      // from src so dev/build never read a stale dist.
      "@cjhyy/code-shell-web/composer-mention": resolve(
        __dirname,
        "../web/src/lib/composer-mention.ts",
      ),
      "@cjhyy/code-shell-web": resolve(__dirname, "../web/src/index.ts"),
    },
  },
});
