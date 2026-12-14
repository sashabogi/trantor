#!/usr/bin/env node
// Exercise the same session claims used by the app watcher, without requiring a GUI runtime.
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const dir = mkdtempSync(join(tmpdir(), "trantor-unattended-"));
try {
  const policy = fileURLToPath(new URL("../../desktop/src-tauri/src/unattended_policy.rs", import.meta.url));
  const source = join(dir, "tests.rs");
  writeFileSync(source, `#[path = ${JSON.stringify(policy)}]\nmod policy;\n`);
  const binary = join(dir, "tests");
  // test/run gives suites an empty HOME. Locate the installed compiler as its build gate does;
  // the test binary itself still runs in the isolated suite environment.
  const env = { ...process.env, RUSTUP_HOME: process.env.RUSTUP_HOME || join(userInfo().homedir, ".rustup") };
  const compile = spawnSync("rustc", ["--edition=2021", "--test", source, "-o", binary], { stdio: "inherit", env });
  // A machine without a Rust toolchain can't run this suite; say so instead of failing it.
  if (compile.error?.code === "ENOENT") { console.log("SKIP test-unattended-handoff: rustc is not installed here"); process.exit(0); }
  if (compile.error) throw compile.error;
  if (compile.status !== 0) process.exitCode = 1;
  else {
    const run = spawnSync(binary, [], { stdio: "inherit" });
    if (run.error) throw run.error;
    process.exitCode = run.status ?? 1;
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
