import { mkdtempSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const rustupHome = process.env.RUSTUP_HOME || join(homedir(), ".rustup");
await import("../isolate-bus.mjs");
const env = { ...process.env, RUSTUP_HOME: rustupHome };
const rustc = spawnSync("rustc", ["--version"], { env, encoding: "utf8" });
if (rustc.error && rustc.error.code !== "ENOENT") throw rustc.error;
if (rustc.status !== 0) {
  console.log("test-hub-timeout-budget skipped: cargo not installed or Rust toolchain unavailable (rustc required)");
  process.exit(0);
}
const root = fileURLToPath(new URL("../../", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "hub-timeout-"));
const binary = join(dir, "timeout-tests");
const compiled = spawnSync("rustc", ["--edition=2021", "--test", join(root, "desktop/src-tauri/src/hub_timeout.rs"), "-o", binary], {
  stdio: "inherit", env,
});
if (compiled.status !== 0) process.exitCode = compiled.status ?? 1;
else process.exitCode = spawnSync(binary, { stdio: "inherit" }).status ?? 1;
