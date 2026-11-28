#!/usr/bin/env node
// `trantor connect` relay-env drill (#7893, #7938, #13916). connect used to build the relay entry with `||=`, so an
// entry written by an older connect (kimi's was {RELAY_AGENT: kimi} only) was never refreshed — an MCP
// spawned with a scrubbed env had nothing to resolve from. Every case runs in a temp HOME + temp bus
// dir with stub CLIs on PATH; the kimi-code cases run entirely inside that fake HOME too.
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, chmodSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { drillEnv } from "../drill-env.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const PIN = "http://127.0.0.1:3";

let pass = 0, fail = 0;
const ok = (name, condition, detail = "") => {
  console.log(`  ${condition ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  condition ? pass++ : fail++;
};

const stub = (dir, name) => {
  const p = join(dir, name);
  writeFileSync(p, "#!/bin/sh\nexit 0\n");
  chmodSync(p, 0o755);
};

// Temp machine: HOME, a bus dir pinning project "acme", and a git repo named acme to run connect in.
// `configs` values are written as JSON; `raw` values are written verbatim (TOML bodies).
const setup = (clis, configs = {}, raw = {}) => {
  const work = mkdtempSync(join(tmpdir(), "trantor-connect-env-"));
  const home = join(work, "home");
  const bus = join(work, "bus");
  const fakebin = join(work, "bin");
  const repo = join(work, "acme");
  mkdirSync(fakebin, { recursive: true });
  mkdirSync(repo, { recursive: true });
  mkdirSync(join(bus, "worktrees", "acme"), { recursive: true });
  mkdirSync(home, { recursive: true });
  for (const c of clis) stub(fakebin, c);
  stub(fakebin, "graft");
  writeFileSync(join(bus, "config.json"), JSON.stringify({ hubs: { acme: PIN } }));
  execSync("git init -q", { cwd: repo });
  for (const [rel, body] of Object.entries(configs)) writeOne(join(home, rel), JSON.stringify(body, null, 2));
  for (const [rel, body] of Object.entries(raw)) writeOne(join(home, rel), body);
  const run = (args = []) => spawnSync(process.execPath, [join(ROOT, "bin", "connect.mjs"), ...args], {
    cwd: repo,
    env: drillEnv({ HOME: home, AGENT_BUS_DIR: bus, PATH: `${fakebin}:/usr/bin:/bin` }),
    encoding: "utf8",
  });
  return { work, home, bus, fakebin, repo, run };
};
const writeOne = (p, body) => {
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, body);
};

const relayEnvOf = (home, rel, key = "mcpServers") => {
  try { return JSON.parse(readFileSync(join(home, rel), "utf8"))?.[key]?.relay?.env || null; }
  catch { return null; }
};

console.log("# trantor connect — relay entry env stamp + refresh (#7893)");

// 1. fresh configs: every wired CLI carries agent + hub + project.
{
  const t = setup(["gemini", "kimi"]);
  const r = t.run();
  ok("connect reports the project and hub it stamps", r.status === 0 && new RegExp(`project: acme, hub: ${PIN}`).test(r.stdout), r.stderr || r.stdout);
  // #6724: connect records the checkout's id so a later directory rename keeps the board and pin.
  const marker = (() => { try { return JSON.parse(readFileSync(join(t.work, "acme", ".trantor", "project.json"), "utf8")); } catch { return null; } })();
  ok("connect records the project id in the checkout (.trantor/project.json)", marker?.id === "acme" && marker?.by === "trantor connect" && /project\s+id acme recorded/.test(r.stdout), JSON.stringify({ marker, cwd: t.repo, status: r.status, stdout: r.stdout, stderr: r.stderr }));
  const kimi = relayEnvOf(t.home, ".kimi/mcp.json");
  ok("kimi relay env carries agent and pinned hub, never the project (global config, #7893)",
    kimi?.RELAY_AGENT === "kimi" && kimi?.RELAY_URL === PIN && !("RELAY_PROJECT" in kimi), JSON.stringify(kimi));
  const gemini = relayEnvOf(t.home, ".gemini/settings.json");
  ok("gemini relay env carries the same stamp for its own agent",
    gemini?.RELAY_AGENT === "gemini" && gemini?.RELAY_URL === PIN && !("RELAY_PROJECT" in gemini), JSON.stringify(gemini));
  rmSync(t.work, { recursive: true, force: true });
}

// A scheduler stall on either lookup must not silently skip recording the checkout (#11580).
for (const delayedLookup of [1, 2]) {
  const t = setup(["kimi"]);
  try {
    const realGit = execSync("command -v git", { encoding: "utf8" }).trim();
    const trace = join(t.work, "git-trace.json");
    const shim = join(t.fakebin, "git");
    writeFileSync(shim, `#!${process.execPath}
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
const trace = ${JSON.stringify(trace)};
const calls = existsSync(trace) ? JSON.parse(readFileSync(trace, "utf8")) : [];
const args = process.argv.slice(2);
if (args.includes("--show-toplevel")) {
  calls.push({ cwd: process.cwd(), args });
  writeFileSync(trace, JSON.stringify(calls));
  if (calls.length === ${delayedLookup}) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2500);
}
const result = spawnSync(${JSON.stringify(realGit)}, args, { stdio: "inherit" });
process.exit(result.status ?? 1);
`);
    writeOne(join(t.fakebin, "package.json"), '{"type":"module"}');
    chmodSync(shim, 0o755);
    const r = t.run();
    const markerPath = join(t.repo, ".trantor", "project.json");
    const marker = existsSync(markerPath) ? JSON.parse(readFileSync(markerPath, "utf8")) : null;
    ok(`connect records the checkout after git lookup ${delayedLookup} stalls`,
      r.status === 0 && marker?.id === "acme" && marker?.by === "trantor connect",
      JSON.stringify({ marker, trace: JSON.parse(readFileSync(trace, "utf8")), stdout: r.stdout, stderr: r.stderr }));
  } finally {
    rmSync(t.work, { recursive: true, force: true });
  }
}

// 2. THE INCIDENT SHAPE: a stale entry with RELAY_AGENT only — refreshed, user keys kept.
{
  const t = setup(["kimi"], { ".kimi/mcp.json": { mcpServers: { relay: { command: "node", args: ["/old/mcp.mjs"], env: { RELAY_AGENT: "kimi", CUSTOM: "keep" } } } } });
  const r = t.run();
  const env = relayEnvOf(t.home, ".kimi/mcp.json");
  ok("a stale RELAY_AGENT-only entry is refreshed with the hub",
    env?.RELAY_URL === PIN && !("RELAY_PROJECT" in env), JSON.stringify(env));
  ok("the refresh keeps the user's own env keys and command",
    env?.CUSTOM === "keep" && relayCommand(t.home, ".kimi/mcp.json") === "/old/mcp.mjs", JSON.stringify(env));
  ok("the refresh is reported and backed up",
    /kimi\s+wired/.test(r.stdout) && existsSync(join(t.home, ".kimi", "mcp.json.bak-" + new Date().toISOString().slice(0, 10))), r.stdout);
  rmSync(t.work, { recursive: true, force: true });
}

// 3. idempotence: a current entry reports already wired, byte-untouched.
{
  const t = setup(["kimi"]);
  t.run();
  const before = readFileSync(join(t.home, ".kimi", "mcp.json"), "utf8");
  const r = t.run();
  ok("a current entry reports already wired", r.status === 0 && /kimi\s+already wired/.test(r.stdout), r.stdout);
  ok("already wired leaves the config byte-identical", readFileSync(join(t.home, ".kimi", "mcp.json"), "utf8") === before);
  rmSync(t.work, { recursive: true, force: true });
}

// 4. codex TOML: a stale single-line env table is refreshed in place; a custom one is left alone.
{
  const t = setup(["codex"], {}, { ".codex/config.toml": '[mcp_servers.relay]\ncommand = "node"\nargs = ["/old/mcp.mjs"]\nenv = { RELAY_AGENT = "codex" }\n' });
  const r = t.run();
  const toml = readFileSync(join(t.home, ".codex", "config.toml"), "utf8");
  ok("codex's stale relay env line is refreshed in place",
    /relay env refreshed/.test(r.stdout) && toml.includes(`env = { RELAY_AGENT = "codex", RELAY_URL = "${PIN}" }`), toml);
  rmSync(t.work, { recursive: true, force: true });
}
{
  const custom = '[mcp_servers.relay]\ncommand = "node"\nenv = {\n  RELAY_AGENT = "codex",\n  TOKEN = "x",\n}\n';
  const t = setup(["codex"], {}, { ".codex/config.toml": custom });
  const r = t.run();
  const toml = readFileSync(join(t.home, ".codex", "config.toml"), "utf8");
  ok("a hand-rolled multi-line codex env table is left untouched and named",
    /relay env kept \(custom shape\)/.test(r.stdout) && toml.startsWith(custom), toml);
  rmSync(t.work, { recursive: true, force: true });
}

// 5. opencode stays host-neutral: no RELAY_URL/RELAY_PROJECT stamped into a multi-seat config.
{
  const t = setup(["opencode"]);
  t.run();
  const env = JSON.parse(readFileSync(join(t.home, ".config/opencode/opencode.json"), "utf8"))?.mcp?.relay?.environment || {};
  ok("opencode's environment carries no project/hub stamp (hosted seats keep ambient env)",
    !("RELAY_URL" in env) && !("RELAY_PROJECT" in env) && env.RELAY_AGENT_FALLBACK === "opencode", JSON.stringify(env));
  rmSync(t.work, { recursive: true, force: true });
}

// 6. kimi-code (#7938): a second kimi install reads ~/.kimi-code/mcp.json — same relay shape,
// detected by config.toml presence (existsSync only; the config itself is never read).
{
  const t = setup(["kimi"], {
    ".kimi-code/config.toml": "# kimi-code config — its presence is the signal; connect never reads it\n",
    ".kimi-code/mcp.json": { mcpServers: { relay: { command: "node", args: ["/old/mcp.mjs"], env: { RELAY_URL: "http://127.0.0.1:4477", CUSTOM: "keep" } } } },
  });
  const r = t.run();
  const env = relayEnvOf(t.home, ".kimi-code/mcp.json");
  ok("the #7938 incident shape: kimi-code's hard-coded 127.0.0.1 hub is refreshed to the pin",
    env?.RELAY_URL === PIN, JSON.stringify(env));
  ok("kimi-code gets the same kimi stamp — agent yes, project never — and keeps user keys",
    env?.RELAY_AGENT === "kimi" && env?.CUSTOM === "keep" && !("RELAY_PROJECT" in env), JSON.stringify(env));
  ok("connect names the kimi-code file it wrote", /kimi-code\s+wired.*\.kimi-code\/mcp\.json/s.test(r.stdout), r.stdout);
  rmSync(t.work, { recursive: true, force: true });
}

// 7. Kimi Code's config directory is the install signal: current installs need no config.toml.
{
  const t = setup(["kimi"], { ".kimi-code/mcp.json": { mcpServers: { relay: { env: { RELAY_URL: "http://127.0.0.1:9" } } } } });
  const r = t.run();
  ok("without config.toml the kimi-code file is still wired",
    relayEnvOf(t.home, ".kimi-code/mcp.json")?.RELAY_URL === PIN, r.stdout);
  ok("the legacy kimi file is wired alongside it",
    relayEnvOf(t.home, ".kimi/mcp.json")?.RELAY_URL === PIN);
  rmSync(t.work, { recursive: true, force: true });
}

// 8. the kimi binary is gone but its old config remains: kimi-code still wires (config.toml is
// the trigger, not the binary), and the orphaned file is named with the hub it is stuck on.
{
  const t = setup([], {
    ".kimi/mcp.json": { mcpServers: { relay: { env: { RELAY_URL: "http://127.0.0.1:4477" } } } },
    ".kimi-code/config.toml": "# presence only\n",
  });
  const r = t.run();
  ok("kimi-code wires with no kimi binary on PATH",
    relayEnvOf(t.home, ".kimi-code/mcp.json")?.RELAY_URL === PIN);
  ok("the orphaned ~/.kimi config is warned about, neither clobbered nor hidden",
    /WARN/.test(r.stdout) && /127\.0\.0\.1:4477/.test(r.stdout) && relayEnvOf(t.home, ".kimi/mcp.json")?.RELAY_URL === "http://127.0.0.1:4477", r.stdout);
  rmSync(t.work, { recursive: true, force: true });
}

// 9. #13916: a Kimi Code install is preferred and both config generations are wired, even when
// the install has created only its directory (no config.toml or mcp.json yet).
{
  const t = setup(["kimi"], {}, { ".kimi-code/region": "global\n" });
  const r = t.run();
  const code = relayEnvOf(t.home, ".kimi-code/mcp.json");
  const legacy = relayEnvOf(t.home, ".kimi/mcp.json");
  ok("a directory-only Kimi Code install gets its own relay config",
    r.status === 0 && code?.RELAY_AGENT === "kimi" && code?.RELAY_URL === PIN, r.stderr || r.stdout);
  ok("Kimi Code and legacy Kimi are both wired", code?.RELAY_URL === PIN && legacy?.RELAY_URL === PIN);
  const codeReport = r.stdout.indexOf(".kimi-code/mcp.json");
  const legacyReport = r.stdout.indexOf(".kimi/mcp.json");
  ok("Kimi Code is the preferred install in the report",
    codeReport >= 0 && legacyReport >= 0 && codeReport < legacyReport, r.stdout);
  ok("an international region does not draw a mainland warning", !/WARN:.*mainland-cn/.test(r.stdout), r.stdout);
  rmSync(t.work, { recursive: true, force: true });
}

// 10. #13916: Kimi Code's region file can select the China login flow on a non-China server.
{
  const t = setup(["kimi"], {}, { ".kimi-code/region": "mainland-cn\n" });
  const r = t.run();
  ok("mainland-cn draws a warning naming the region file and remedy",
    /WARN:.*\.kimi-code\/region/.test(r.stdout) && /mainland-cn/.test(r.stdout) && /outside (mainland )?China/i.test(r.stdout), r.stdout);
  rmSync(t.work, { recursive: true, force: true });
}

// 11. #14322: an opencode config with comments is JSONC. connect must not rewrite it as JSON (the
// user's comments would vanish): it leaves the file byte for byte and names the key to add.
{
  const body = '{\n  // my model\n  "model": "x/y",\n  "provider": { "k": { "apiKey": "sk-secret" } },\n}\n';
  const t = setup(["opencode"], {}, { ".config/opencode/opencode.json": body });
  const r = t.run();
  ok("a JSONC opencode config is left byte for byte",
    readFileSync(join(t.home, ".config/opencode/opencode.json"), "utf8") === body);
  ok("connect says what to add by hand, naming the key", /has comments, left untouched.*\bmcp\b/.test(r.stdout), r.stdout.slice(0, 400));
  ok("and never prints a value from the user's config", !r.stdout.includes("sk-secret"));
  rmSync(t.work, { recursive: true, force: true });
}

// 12. #14536: codex loses the whole graft section and generated comment, never its relay or neighbors.
{
  const raw = `[mcp_servers.relay]\ncommand = "node"\nargs = ["/old/mcp.mjs"]\nenv = { RELAY_AGENT = "codex" }\n\n# trantor — Graft code-graph tools\n[mcp_servers.graft]\ncommand = "graft"\nargs = ["mcp"]\n\n[other]\nvalue = 1\n`;
  const t = setup(["codex"], {}, { ".codex/config.toml": raw });
  const r = t.run();
  const toml = readFileSync(join(t.home, ".codex", "config.toml"), "utf8");
  ok("codex removes its graft MCP section and reports it", r.status === 0 && /codex\s+graft MCP removed/.test(r.stdout) && !toml.includes("[mcp_servers.graft]") && !toml.includes("Graft code-graph"), r.stdout);
  ok("codex keeps relay and the following section", toml.includes("[mcp_servers.relay]") && toml.includes("[other]\nvalue = 1"), toml);
  const before = readFileSync(join(t.home, ".codex", "config.toml"), "utf8");
  const second = t.run();
  ok("codex graft removal is idempotent", second.status === 0 && readFileSync(join(t.home, ".codex", "config.toml"), "utf8") === before, second.stdout);
  rmSync(t.work, { recursive: true, force: true });
}

// 13. #14536: JSON-config CLIs remove existing graft entries and remain byte-stable on rerun.
{
  const t = setup(["gemini", "kimi", "opencode"], {
    ".gemini/settings.json": { mcpServers: { graft: { command: "graft", args: ["mcp"] } } },
    ".kimi/mcp.json": { mcpServers: { graft: { command: "graft", args: ["mcp"] } } },
    ".config/opencode/opencode.json": { mcp: { graft: { type: "local", command: ["graft", "mcp"], enabled: true } } },
  });
  const r = t.run();
  const gemini = JSON.parse(readFileSync(join(t.home, ".gemini/settings.json"), "utf8"));
  const kimi = JSON.parse(readFileSync(join(t.home, ".kimi/mcp.json"), "utf8"));
  const opencode = JSON.parse(readFileSync(join(t.home, ".config/opencode/opencode.json"), "utf8"));
  ok("gemini, kimi and opencode all drop graft MCP", !gemini.mcpServers.graft && !kimi.mcpServers.graft && !opencode.mcp.graft);
  ok("each JSON removal is reported", (r.stdout.match(/graft MCP removed/g) || []).length === 3, r.stdout);
  ok("relay entries are still wired alongside the cleanup", !!gemini.mcpServers.relay && !!kimi.mcpServers.relay && !!opencode.mcp.relay);
  const before = [".gemini/settings.json", ".kimi/mcp.json", ".config/opencode/opencode.json"].map(p => readFileSync(join(t.home, p), "utf8"));
  const second = t.run();
  const after = [".gemini/settings.json", ".kimi/mcp.json", ".config/opencode/opencode.json"].map(p => readFileSync(join(t.home, p), "utf8"));
  ok("JSON graft cleanup is byte-idempotent on rerun", second.status === 0 && JSON.stringify(after) === JSON.stringify(before), second.stdout);
  rmSync(t.work, { recursive: true, force: true });
}

function relayCommand(home, rel, key = "mcpServers") {
  try { return JSON.parse(readFileSync(join(home, rel), "utf8"))?.[key]?.relay?.args?.[0] || ""; } catch { return ""; }
}

console.log(`# connect-relay-env: ${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
