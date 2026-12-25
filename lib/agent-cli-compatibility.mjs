// One version contract for the desktop, doctor and the machine that launches a CLI.
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { seatCli } from "./agent-preferences.mjs";

export const AGENT_CLIS = JSON.parse(readFileSync(new URL("./agent-cli-versions.json", import.meta.url), "utf8"));

export function versionParts(raw) {
  const words = String(raw || "").trim().split(/\s+/);
  const core = (words[0] === "codex-cli" ? words[1] : words[0])?.replace(/^v+/, "");
  return /^\d+\.\d+\.\d+(?:\.\d+)*$/.test(core || "") ? core.split(".").map(Number) : null;
}
function compare(a, b) {
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i] - b[i];
  return a.length - b.length;
}

export function probeAgentCli(spec, { env = process.env } = {}) {
  const result = spawnSync(spec.cli, ["--version"], { env, encoding: "utf8", timeout: 5000, maxBuffer: 64 * 1024, stdio: ["ignore", "pipe", "pipe"] });
  const raw = String(result.stdout || "").trim();
  const parts = !result.error && result.status === 0 ? versionParts(raw) : null;
  if (!parts) return { state: "unknown", message: `${spec.cli} version could not be read`, spec };
  const installed = parts.join(".");
  if (compare(parts, versionParts(spec.minimum)) < 0) {
    const feature = spec.features.length
      ? spec.features.map(row => `${row.name} needs ${row.verified_from} (${row.why})`).join("; ")
      : `${spec.minimum_feature} needs ${spec.minimum}`;
    return { state: "below_minimum", spec, message: `${spec.cli} ${installed} is installed; Trantor needs ${spec.minimum} or later; ${feature}; update with: ${spec.update_command}.` };
  }
  if (compare(parts, versionParts(spec.verified_up_to)) > 0) {
    return { state: "newer_than_verified", spec, message: `${spec.cli} ${installed} is newer than verified by Trantor (up to ${spec.verified_up_to}).` };
  }
  return { state: "ok", spec, message: `${spec.cli} ${installed} within the verified range (${spec.minimum}–${spec.verified_up_to})` };
}

/** A claude seat always runs with bypassed permissions, and Claude Code refuses that to root. "" when it can run. */
export function claudeAsRootProblem(agents, uid = process.getuid?.()) {
  return uid === 0 && agents.includes("claude") ? "Claude Code does not run unattended as root." : "";
}

// Unknown/missing versions retain the desktop's non-blocking policy; installation checks belong
// to the caller. Dry runs never probe the host. Provider aliases share one opencode probe.
export function checkAgentCliLaunch(agents, { dry = false, env = process.env, log = console.error } = {}) {
  if (dry) return;
  for (const cli of new Set(agents.map(seatCli))) {
    const spec = AGENT_CLIS.find(row => row.cli === cli);
    if (!spec) continue;
    const row = probeAgentCli(spec, { env });
    if (row.state === "below_minimum") throw new Error(row.message);
    if (row.state === "newer_than_verified") log(row.message);
  }
}
