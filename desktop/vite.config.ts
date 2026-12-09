import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
// @ts-expect-error node builtins have no types in this package (no @types/node)
import { readFileSync } from "node:fs";

// @ts-expect-error process is a nodejs global
const host = process.env.TAURI_DEV_HOST;

// #14809: the "What's new" sheet reads the release notes baked in here, so they ship inside the app.
function changelog(): string {
  try { return readFileSync(new URL("../CHANGELOG.md", import.meta.url), "utf8"); } catch { return ""; }
}

// https://vite.dev/config/
export default defineConfig(async () => ({
  plugins: [react(), tailwindcss()],
  define: { __TRANTOR_CHANGELOG__: JSON.stringify(changelog()) },

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching `src-tauri`
      ignored: ["**/src-tauri/**"],
    },
  },

  // The language-server client (monaco-languageclient + @codingame/monaco-vscode-api) loads its
  // worker with code-splitting, which the default `iife` worker format cannot emit — `es` is the
  // worker format the vscode-api ships against. Local bundling only, nothing from a CDN (#5857).
  worker: {
    format: "es",
  },
}));
