#!/usr/bin/env node
// Per-project hub routing (TDD §12.1, #3932): RELAY_URL → hubs[project] → global `url` → the
// local default, fail-open on a corrupt or missing config, since hooks must never throw.
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startTestHub } from "../lib/test-hub.mjs";

const dir = mkdtempSync(join(tmpdir(), "trantor-hubrt-"));
process.env.AGENT_BUS_DIR = dir;                 // must be set BEFORE importing the module
delete process.env.RELAY_URL;

const { resolveHub, setProjectHub, unsetProjectHub, readConfig, DEFAULT_HUB_URL } = await import("../../lib/project.mjs");
const { relayUrl } = await import("../../hooks/lib/api.mjs");

let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => { if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ ${name}${extra ? " — " + extra : ""}`); } };

console.log("\nResolution chain (no config):");
ok("falls back to the built-in local default", resolveHub("example-project-b") === DEFAULT_HUB_URL, resolveHub("example-project-b"));

console.log("\nLegacy global `url` (pre-§12.1 installs keep working):");
writeFileSync(join(dir, "config.json"), JSON.stringify({ url: "http://127.0.0.1:9999" }));
ok("global url applies to any project", resolveHub("example-project-b") === "http://127.0.0.1:9999");
ok("…and to a different project", resolveHub("trantor") === "http://127.0.0.1:9999");

console.log("\nPer-project pin wins over the global url:");
setProjectHub("example-project-b", "http://10.0.0.5:4477/");
ok("pinned project resolves to its hub (trailing slash stripped)", resolveHub("example-project-b") === "http://10.0.0.5:4477", resolveHub("example-project-b"));
ok("unpinned project still uses the global url", resolveHub("trantor") === "http://127.0.0.1:9999");
ok("config holds the hubs map", readConfig().hubs?.["example-project-b"] === "http://10.0.0.5:4477");

console.log("\nCodependent projects share one hub:");
setProjectHub("example-project-a", "http://10.0.0.5:4477");
ok("second project pins to the same hub", resolveHub("example-project-a") === "http://10.0.0.5:4477");
ok("first pin is untouched", resolveHub("example-project-b") === "http://10.0.0.5:4477");

console.log("\nRELAY_URL env is the explicit override (tests / crew seats):");
ok("env beats the per-project pin", resolveHub("example-project-b", { RELAY_URL: "http://override:1" }) === "http://override:1");

console.log("\nUnset:");
ok("unset returns true when a pin existed", unsetProjectHub("example-project-b") === true);
ok("unpinned project falls back to the global url", resolveHub("example-project-b") === "http://127.0.0.1:9999");
ok("other pin survives the unset", resolveHub("example-project-a") === "http://10.0.0.5:4477");
ok("unset returns false when no pin existed", unsetProjectHub("example-project-b") === false);
unsetProjectHub("example-project-a");

console.log("\nValidation:");
{ let threw = false; try { setProjectHub("x", "not-a-url"); } catch { threw = true; } ok("set rejects a non-http(s) url", threw); }
{ let threw = false; try { setProjectHub("", "http://ok:1"); } catch { threw = true; } ok("set rejects an empty project", threw); }

console.log("\nFail-open (hook contract — never throw):");
writeFileSync(join(dir, "config.json"), "{ not json !!!");
ok("corrupt config resolves to the default, no throw", resolveHub("example-project-b") === DEFAULT_HUB_URL);
writeFileSync(join(dir, "config.json"), JSON.stringify({ hubs: "garbage" }));
ok("non-object hubs map is ignored", resolveHub("example-project-b") === DEFAULT_HUB_URL);
rmSync(join(dir, "config.json"), { force: true });
ok("missing config resolves to the default", resolveHub("example-project-b") === DEFAULT_HUB_URL);

console.log("\nhooks/lib/api.mjs relayUrl() follows the same chain:");
writeFileSync(join(dir, "config.json"), JSON.stringify({ url: "http://127.0.0.1:9999", hubs: { trantor: "http://10.0.0.5:4477" } }));
process.env.RELAY_PROJECT = "trantor";
ok("relayUrl resolves this project's pin", relayUrl() === "http://10.0.0.5:4477", relayUrl());
ok("explicit project arg wins", relayUrl("other") === "http://127.0.0.1:9999");
delete process.env.RELAY_PROJECT;
rmSync(join(dir, "config.json"), { force: true });
ok("relayUrl fail-opens to the default with no config", relayUrl() === DEFAULT_HUB_URL);

console.log("\nwriteConfig replaces config.json atomically (#14801):");
{
  const cfgPath = join(dir, "config.json");
  writeFileSync(cfgPath, JSON.stringify({ url: "http://100.64.0.10:4477" }));
  chmodSync(cfgPath, 0o600);
  setProjectHub("trantor", "http://100.64.0.10:4477");
  ok("the existing 0600 mode survives the rewrite", (statSync(cfgPath).mode & 0o777) === 0o600, (statSync(cfgPath).mode & 0o777).toString(8));
  ok("no temp file is left beside config.json", readdirSync(dir).every(name => !name.endsWith(".tmp")), readdirSync(dir).join(","));
  // A writer in another process rewrites a large config in a tight loop while this process reads it.
  const projectModule = fileURLToPath(new URL("../../lib/project.mjs", import.meta.url));
  const writer = spawn(process.execPath, ["--input-type=module", "-e", `
    const { writeConfigPublic } = await import(${JSON.stringify(projectModule)});
    const pad = "x".repeat(200000);
    for (let n = 0; n < 1500; n++) writeConfigPublic({ url: "http://100.64.0.10:4477", pad, n });
  `], { env: { ...process.env, AGENT_BUS_DIR: dir }, stdio: "ignore" });
  const exited = new Promise(resolve => writer.on("exit", resolve));
  let reads = 0, invalid = 0, done = false;
  exited.then(() => { done = true; });
  while (!done) {
    for (let i = 0; i < 200; i++) {
      try { JSON.parse(readFileSync(cfgPath, "utf8")); } catch { invalid++; }
      reads++;
    }
    await new Promise(resolve => setImmediate(resolve));
  }
  ok("a reader racing writeConfig never sees invalid JSON", reads > 0 && invalid === 0, `${invalid} of ${reads} reads were invalid`);
}

rmSync(dir, { recursive: true, force: true });

console.log("\nSplit hub long-poll owns and settles its response once:");
const pollDir = mkdtempSync(join(tmpdir(), "trantor-hubpoll-"));
const pollHub = await startTestHub({ dir: pollDir, env: { RELAY_STORE: "json", RELAY_AUTH: "off" } });
let pollHubError = "";
try {
  const pollBase = pollHub.base;
  const response = await fetch(`${pollBase}/poll?session=drill:routing&since=0&wait=0.001`);
  const payload = await response.json();
  // The hub asks again on equal timers, in order: when this later poll is answered, a leftover timer has run too.
  await (await fetch(`${pollBase}/poll?session=drill:later&since=0&wait=0.001`)).json();
  const health = await fetch(`${pollBase}/health`);
  ok("long-poll timer returns one 200 response", response.status === 200 && Array.isArray(payload.messages), `${response.status} ${JSON.stringify(payload)}`);
  ok("timer cannot answer again or crash the hub", health.status === 200 && pollHub.proc.exitCode === null, pollHubError.trim() || pollHub.stderr.trim());
} catch (error) {
  ok("long-poll drill completes without a second-response throw", false, `${error.message}; ${pollHub.stderr.trim()}`);
} finally {
  await pollHub.stop();
  rmSync(pollDir, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
