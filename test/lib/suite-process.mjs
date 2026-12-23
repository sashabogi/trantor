// One suite in its own temp HOME and process group, stopped with SIGTERM and then SIGKILL.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { constants } from "node:os";
import { join } from "node:path";

const GRACE_MS = Number(process.env.RUN_SUITE_STOP_GRACE_MS || 5_000);
const live = new Set();

function signalGroup(kid, signal) {
  try { process.kill(-kid.pid, signal); } catch { try { kid.kill(signal); } catch {} }
}

/// SIGTERM lets a suite say what it was waiting for; SIGKILL ends whatever is left.
function stopGroup(kid) {
  signalGroup(kid, "SIGTERM");
  return setTimeout(() => signalGroup(kid, "SIGKILL"), GRACE_MS);
}

/// Suites sit in their own groups, so a signal to the runner has to be passed on.
export function stopSuitesOnSignal() {
  for (const signal of ["SIGHUP", "SIGINT", "SIGTERM"]) {
    process.once(signal, () => {
      const exit = () => process.exit(128 + constants.signals[signal]);
      if (!live.size) exit();
      for (const run of live) run.stop(exit);
    });
  }
}

const desktopMissing = (root, pkg) => {
  if (existsSync(join(root, "desktop", "node_modules", pkg))) return null;
  return `desktop packages are not installed (desktop/node_modules/${pkg} is missing), run pnpm -C desktop install first.`;
};

function suiteEnv(root, extra) {
  const outDir = join(root, ".agent-bus-out");
  mkdirSync(outDir, { recursive: true });
  const home = mkdtempSync(join(outDir, "suite-home-"));
  mkdirSync(join(home, "tmp"));
  const env = { ...process.env, GIT_CEILING_DIRECTORIES: outDir, HOME: home, TMPDIR: join(home, "tmp"), AGENT_BUS_DIR: join(home, ".agent-bus"), TRANTOR_NO_KEYCHAIN: "1", TRANTOR_SECRETS_BACKEND: "file", ...extra };
  return { home, env };
}

export function runSuite(s, { root, timeoutMs }) {
  const missing = s.needs && desktopMissing(root, s.needs);
  if (missing) return Promise.resolve({ ...s, code: 1, signal: null, timedOut: false, missing, out: missing, ms: 0 });
  const [cmd, args] = s.cmd || (s.rel.endsWith(".sh") ? ["bash", [s.rel]] : [process.execPath, [s.rel]]);
  return new Promise((resolveRun) => {
    const started = Date.now();
    const { home, env } = suiteEnv(root, s.env);
    const kid = spawn(cmd, args, { cwd: root, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", timedOut = false, hardKill = null, stopped = null;
    const run = { stop: (then) => { stopped = then; hardKill ??= stopGroup(kid); } };
    live.add(run);
    const timer = setTimeout(() => { timedOut = true; hardKill ??= stopGroup(kid); }, s.timeoutMs || timeoutMs);
    kid.stdout.on("data", d => (out += d));
    kid.stderr.on("data", d => (out += d));
    kid.on("close", (code, signal) => {
      clearTimeout(timer);
      clearTimeout(hardKill);
      // Reap the WHOLE process group on every exit, not only on timeout (#6447 CI bounce): a
      // suite that throws leaves its spawned hubs alive, holding their fixed ports, and the
      // NEXT run's suite on that port talks to a poisoned orphan. Suites that cleaned up lose
      // nothing (their group is already gone; ESRCH is swallowed).
      try { process.kill(-kid.pid, "SIGKILL"); } catch {}
      rmSync(home, { recursive: true, force: true });
      live.delete(run);
      if (stopped) { if (!live.size) stopped(); return; }
      // A suite that handles SIGTERM and exits 0 still ran out of time.
      resolveRun({ ...s, code: timedOut && code === 0 ? null : code, signal, timedOut, out, ms: Date.now() - started });
    });
  });
}
