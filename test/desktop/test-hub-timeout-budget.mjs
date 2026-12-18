import { mkdtempSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const rustupHome = process.env.RUSTUP_HOME || join(homedir(), ".rustup");
await import("../isolate-bus.mjs");
const root = fileURLToPath(new URL("../../", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "hub-timeout-"));
const binary = join(dir, "timeout-tests");
const compiled = spawnSync("rustc", ["--edition=2021", "--test", join(root, "desktop/src-tauri/src/hub_timeout.rs"), "-o", binary], {
  stdio: "inherit", env: { ...process.env, RUSTUP_HOME: rustupHome },
});
if (compiled.status !== 0) process.exitCode = compiled.status ?? 1;
else process.exitCode = spawnSync(binary, { stdio: "inherit" }).status ?? 1;
