// #18303: the production IO for `trantor machine test` — SSH over the machine's saved route,
// hub reads/writes through the shared signed client, and the local `trantor up`. Everything here
// is swappable in tests (see test/crew/test-machine-test.mjs, which fakes all of it).
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readMachinesConfig } from "../machines.mjs";
import { machineSshArgs } from "../machine-ssh-config.mjs";
import { checkoutFor, hostId } from "../project.mjs";
import { signedGet, signedPost } from "../../hooks/lib/api.mjs";
import { shellQuote, parseJsonOutput } from "../../bin/crew/core.mjs";

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

function sshExec(route, command, { timeout = 60_000, env = process.env } = {}) {
  const args = [...machineSshArgs(route, ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10"], { env }), route, `exec "\${SHELL:-/bin/sh}" -lc ${shellQuote(command)}`];
  const r = spawnSync("ssh", args, { encoding: "utf8", timeout, env, maxBuffer: 1024 * 1024 });
  if (r.error) throw new Error(r.error.code === "ETIMEDOUT" ? `ssh ${route} timed out` : `ssh ${route}: ${r.error.message}`);
  if (r.status !== 0) throw new Error(String(r.stderr || "").trim().split("\n").filter(Boolean).at(-1) || `ssh ${route} exited ${r.status}`);
  return String(r.stdout || "");
}

export function createMachineTestIo({ signal, emit = line => console.log(JSON.stringify(line)), env = process.env } = {}) {
  // Same derivation hooks/lib/api.mjs uses, with the project pinned by the caller, not the cwd.
  const from = project => env.RELAY_SESSION
    || (env.RELAY_AGENT ? `${env.RELAY_AGENT}:${project}` : `${hostId()}:${project}`);
  const peers = async project => {
    const response = await signedGet(`/peers?project=${encodeURIComponent(project)}`, { project, timeoutMs: 8000 });
    if (!response.ok) throw new Error(response.reason || response.json?.error || `hub HTTP ${response.status}`);
    return Array.isArray(response.json?.peers) ? response.json.peers : [];
  };
  return {
    signal,
    emit,
    registry: label => {
      const entry = readMachinesConfig().machines?.[label];
      return entry ? { ssh: entry.ssh } : null;
    },
    checkout: project => checkoutFor(project, env),
    peers,
    // No --as: the seat name is the one trantor up claims for itself (a name nobody held), and
    // run.mjs takes it from this answer — a fixed name would be refused by the enrolment service.
    up: ({ agent, label, project, checkout, timeoutMs }) => {
      const r = spawnSync(process.execPath, [join(ROOT, "bin/cli.mjs"), "up", agent, "--machine", label, "--await-contract", "--json"], {
        cwd: checkout, env: { ...env, RELAY_PROJECT: project }, encoding: "utf8", timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024,
      });
      if (r.error) return { ok: false, reason: r.error.code === "ETIMEDOUT" ? `the start command timed out after ${Math.round(timeoutMs / 1000)}s` : `the start command could not run: ${r.error.message}` };
      const json = parseJsonOutput(String(r.stdout || "").trim().split("\n").at(-1) || "");
      if (!json) return { ok: false, reason: String(r.stderr || "").trim().split("\n").filter(Boolean).at(-1) || `the start command exited ${r.status} without a result` };
      return json;
    },
    send: async ({ project, to, text }) => {
      const response = await signedPost("/send", { from: from(project), to, project, text }, { project, timeoutMs: 8000 });
      if (!response.ok) return { ok: false, reason: response.reason || response.json?.error || `hub HTTP ${response.status}` };
      return { ok: true };
    },
    ssh: (route, command) => sshExec(route, command, { env }),
    down: (route, project, seat) => {
      const remote = `env TRANTOR_DOWN_HERE=1 RELAY_PROJECT=${shellQuote(project)} trantor down ${shellQuote(seat)} --json`;
      const r = spawnSync("ssh", [...machineSshArgs(route, ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10"], { env }), route, remote], { encoding: "utf8", timeout: 120_000, env, maxBuffer: 1024 * 1024 });
      if (r.error) return { ok: false, reason: r.error.code === "ETIMEDOUT" ? `ssh ${route} timed out` : `ssh ${route}: ${r.error.message}` };
      const json = parseJsonOutput(String(r.stdout || "").trim().split("\n").at(-1) || "");
      if (json?.ok === true) return { ok: true };
      return { ok: false, reason: String(json?.reason || "").trim() || String(r.stderr || "").trim().split("\n").filter(Boolean).at(-1) || `ssh ${route} exited ${r.status}` };
    },
  };
}
