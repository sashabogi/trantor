import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

if (Number(process.versions.node.split(".")[0]) !== 26) {
  throw new Error("Desktop tests require Node 26. Run npm --prefix desktop test -- <test-file> to select it.");
}

// Node by default: the modules under test are pure logic. happy-dom is opt-in per file
// (// @vitest-environment happy-dom) for the rare test that truly needs DOM.
export default defineConfig({
  // #14264: worktrees share installed dependencies, including SVG assets loaded through Vite.
  server: { fs: { allow: [realpathSync(new URL(".", import.meta.url)), realpathSync(new URL("./node_modules", import.meta.url))] } },
  // #14809: vite.config.ts bakes CHANGELOG.md in; tests pass their own notes instead.
  define: { __TRANTOR_CHANGELOG__: JSON.stringify("") },
  test: {
    // the CI Mac runs a whole screen test in several seconds
    testTimeout: process.env.CI ? 20_000 : 5_000,
    environment: "node",
    // #17965: unbounded workers reached 4.5 GB each and filled the machine's memory.
    maxWorkers: 4,
    minWorkers: 1,
    poolOptions: { forks: { execArgv: ["--max-old-space-size=2048"] } },
    setupFiles: [fileURLToPath(new URL("./src/testSetup.ts", import.meta.url))],
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
  },
});
