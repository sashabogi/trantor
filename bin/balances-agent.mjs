#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stableNodeExec } from "../lib/launch-node.mjs";
import { reloadLaunchAgent } from "../lib/launchd.mjs";
import { busDir } from "../lib/project.mjs";
import { sessionContext } from "../hooks/lib/api.mjs";

export const BALANCES_LABEL = "com.trantor.balances";
const SELF = fileURLToPath(import.meta.url);
const BALANCES_SCRIPT = join(dirname(SELF), "balances.mjs");
const xml = value => String(value).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c]);

export function balancesPlist({ bus, home = homedir(), script = SELF, path = process.env.PATH || "/usr/bin:/bin", context = sessionContext() }) {
  const body = stableNodeExec(script, ["run"]);
  const env = { AGENT_BUS_DIR: bus, HOME: home, PATH: path, RELAY_SESSION: context.session, RELAY_PROJECT: context.project };
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${BALANCES_LABEL}</string>
<key>ProgramArguments</key><array><string>/bin/bash</string><string>-c</string><string>${xml(body)}</string></array>
<key>EnvironmentVariables</key><dict>${Object.entries(env).map(([key, value]) => `<key>${key}</key><string>${xml(value)}</string>`).join("")}</dict>
<key>RunAtLoad</key><true/>
<key>StartInterval</key><integer>240</integer>
<key>StandardOutPath</key><string>${xml(join(bus, "balances-launchd.log"))}</string>
<key>StandardErrorPath</key><string>${xml(join(bus, "balances-launchd.log"))}</string>
</dict></plist>
`;
}

// #14753: an empty project signs as "<host>:" and the shared hub answers 401, so up refuses it.
export function installContext(argv = [], context = sessionContext(), env = process.env) {
  const at = argv.indexOf("--project");
  const project = at >= 0 ? String(argv[at + 1] || "") : context.project;
  if (!project || project.startsWith("-")) throw new Error("balances collector needs a project identity: run `up` from a project checkout or pass --project <name>");
  const session = at >= 0 && !env.RELAY_SESSION ? `${context.session.split(":")[0]}:${project}` : context.session;
  return { session, project };
}

function errorDetail(result) {
  const detail = String(result.error?.message || result.stderr || result.stdout || `balances exited with status ${result.status ?? "unknown"}`).trim();
  return detail.slice(0, 1000);
}

export function runBalancesOnce({
  bus = busDir(),
  script = BALANCES_SCRIPT,
  runner = spawnSync,
  log = message => console.error(message),
} = {}) {
  mkdirSync(bus, { recursive: true });
  const marker = join(bus, "balances-collector.failed");
  const failedBefore = existsSync(marker);
  const result = runner(process.execPath, [script, "--json", "--require-push"], {
    encoding: "utf8",
    env: process.env,
    timeout: 120000,
    maxBuffer: 4 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.status === 0 && !result.error) {
    if (failedBefore) {
      rmSync(marker, { force: true });
      log(`${BALANCES_LABEL}: collector recovered`);
    }
    return 0;
  }
  if (!failedBefore) {
    writeFileSync(marker, `${errorDetail(result)}\n`, { mode: 0o600 });
    log(`${BALANCES_LABEL}: ${errorDetail(result)}`);
  }
  return Number.isInteger(result.status) && result.status !== 0 ? result.status : 1;
}

function launchctl(args) {
  return execFileSync("launchctl", args, { encoding: "utf8", timeout: 8000, stdio: ["ignore", "pipe", "ignore"] });
}

async function main() {
  const cmd = process.argv[2] || "status";
  const bus = busDir();
  const plist = join(homedir(), "Library", "LaunchAgents", `${BALANCES_LABEL}.plist`);
  const service = `gui/${process.getuid?.() ?? 0}/${BALANCES_LABEL}`;
  if (cmd === "run") {
    process.exitCode = runBalancesOnce({ bus });
  } else if (cmd === "up") {
    if (process.platform !== "darwin") throw new Error("balances collector requires launchd");
    const context = installContext(process.argv.slice(3));
    mkdirSync(bus, { recursive: true });
    mkdirSync(dirname(plist), { recursive: true });
    writeFileSync(plist, balancesPlist({ bus, context }), { mode: 0o600 });
    const reloaded = reloadLaunchAgent({ label: BALANCES_LABEL, plist, domain: `gui/${process.getuid?.() ?? 0}` });
    if (!reloaded.ok) throw new Error(reloaded.error);
    console.log(`${BALANCES_LABEL} installed${reloaded.pid ? ` (pid ${reloaded.pid})` : ""}; collecting every 4 minutes`);
  } else if (cmd === "down") {
    try { launchctl(["bootout", service]); } catch {}
    rmSync(plist, { force: true });
    rmSync(join(bus, "balances-collector.failed"), { force: true });
    console.log(`${BALANCES_LABEL} stopped`);
  } else if (cmd === "status") {
    console.log(existsSync(plist) ? launchctl(["print", service]) : `${BALANCES_LABEL} not installed`);
  } else {
    throw new Error("usage: node bin/balances-agent.mjs up [--project <name>]|down|status|run");
  }
}

if (process.argv[1] && resolve(process.argv[1]) === SELF) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
