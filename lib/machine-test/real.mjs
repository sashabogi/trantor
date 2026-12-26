// #18303: the production IO for `trantor machine test` — SSH over the machine's saved route,
// hub reads through the signed client, the local `trantor up --job` and the local `trantor down`
// (down finds the other machine itself). Everything runs asynchronously and answers an
// AbortSignal — the app ends the process group 60s after its SIGTERM. Swappable in tests.
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readMachinesConfig } from "../machines.mjs";
import { machineSshArgs } from "../machine-ssh-config.mjs";
import { checkoutFor } from "../project.mjs";
import { signedGet } from "../../hooks/lib/api.mjs";
import { shellQuote, parseJsonOutput } from "../../bin/crew/core.mjs";

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

// spawn + promise: the event loop stays free, an abort resolves promptly with what stdout arrived
// so far (the process group still gets SIGTERM then SIGKILL), and timeoutMs bounds the whole call.
function spawnAsync(command, args, { env = process.env, timeoutMs = 0, signal, maxBuffer = 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    // detached + group kill: grandchildren inherit the stdio pipes, so killing only the direct
    // child leaves them holding the pipe ends and 'close' never fires — the whole group must go.
    const child = spawn(command, args, { env, detached: process.platform !== "win32" });
    const killTree = sig => {
      try { process.kill(-child.pid, sig); } catch { try { child.kill(sig); } catch {} }
    };
    let stdout = "", stderr = "", done = false;
    const timer = timeoutMs > 0 ? setTimeout(() => {
      killTree("SIGTERM");
      setTimeout(() => killTree("SIGKILL"), 2000).unref();
    }, timeoutMs) : null;
    const settle = (err, extra = {}) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (err) reject(err);
      else resolve({ stdout, stderr, code: child.exitCode, ...extra });
    };
    const onAbort = () => {
      killTree("SIGTERM");
      setTimeout(() => killTree("SIGKILL"), 2000).unref();
      settle(null, { aborted: true }); // prompt: the caller decides from the partial output
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", chunk => { stdout += chunk; if (stdout.length > maxBuffer) killTree("SIGKILL"); });
    child.stderr.on("data", chunk => { stderr += chunk; if (stderr.length > maxBuffer) killTree("SIGKILL"); });
    child.on("error", err => settle(err));
    child.on("close", code => settle(null, { code }));
  });
}

async function sshExec(route, command, { timeoutMs = 60_000, env = process.env, signal } = {}) {
  const args = [...machineSshArgs(route, ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10"], { env }), route, `exec "\${SHELL:-/bin/sh}" -lc ${shellQuote(command)}`];
  const r = await spawnAsync("ssh", args, { env, timeoutMs, signal });
  if (r.aborted) throw new Error("interrupted");
  if (r.code !== 0) throw new Error(String(r.stderr || "").trim().split("\n").filter(Boolean).at(-1) || `ssh ${route} exited ${r.code}`);
  return String(r.stdout || "");
}

export function createMachineTestIo({ signal, emit = line => console.log(JSON.stringify(line)), env = process.env, cli = join(ROOT, "bin/cli.mjs") } = {}) {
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
    // The job rides with the start (`--job machine-test`): the runner's first turn is the canned
    // contract, so nothing crosses the bus — in a leased project only the orchestrator may hand
    // out orders. No --as: the seat name is the one trantor up claims, taken from this answer.
    // On an abort the partial stdout is still parsed: a named seat must be stoppable.
    up: async ({ agent, label, project, checkout, job, timeoutMs }) => {
      // A cancel that arrived before the start never starts it: an abort listener added to an
      // already-aborted signal would never run and the start would wait out its whole timeout.
      if (signal?.aborted) return { ok: false, aborted: true, reason: "the start was aborted" };
      try {
        const r = await spawnAsync(process.execPath, [cli, "up", agent, "--machine", label, "--job", job, "--json"], {
          cwd: checkout, env: { ...env, RELAY_PROJECT: project }, timeoutMs, signal, maxBuffer: 4 * 1024 * 1024,
        });
        const json = parseJsonOutput(String(r.stdout || "").trim().split("\n").at(-1) || "");
        if (r.aborted) return { ok: false, aborted: true, reason: "the start was aborted", seat: json?.seat };
        if (!json) return { ok: false, reason: String(r.stderr || "").trim().split("\n").filter(Boolean).at(-1) || `the start command exited ${r.code} without a result` };
        return json;
      } catch (error) {
        return { ok: false, reason: error.code === "ETIMEDOUT" ? `the start command timed out after ${Math.round(timeoutMs / 1000)}s` : `the start command could not run: ${error.message}` };
      }
    },
    // The stop runs HERE: `trantor down` finds the seat's machine itself; a plain ssh there has
    // no herdr on PATH and stops nothing. cwd is this machine's checkout of the project.
    down: async (project, seat, { timeoutMs } = {}) => {
      const r = await spawnAsync(process.execPath, [cli, "down", seat, "--json"], {
        cwd: checkoutFor(project, env) || undefined, env: { ...env, RELAY_PROJECT: project }, timeoutMs: timeoutMs ?? 120_000, signal,
      });
      if (r.aborted) return { ok: false, reason: "the stop was aborted" };
      const json = parseJsonOutput(String(r.stdout || "").trim().split("\n").at(-1) || "");
      if (json?.ok === true) return { ok: true };
      return { ok: false, reason: String(json?.reason || "").trim() || String(r.stderr || "").trim().split("\n").filter(Boolean).at(-1) || `the stop command exited ${r.code}` };
    },
    ssh: (route, command, { timeoutMs } = {}) => sshExec(route, command, { env, signal, timeoutMs }),
  };
}
