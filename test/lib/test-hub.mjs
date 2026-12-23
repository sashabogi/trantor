// #9832: the ONE hub boot for every suite — spawn hub.mjs and poll GET /health, replacing the per-suite sleep(800) that raced slow boots. Default port binds :0 so
// parallel suites never collide; hub.stop() kills the proc and removes dirs it created itself.
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { drillEnv } from "../drill-env.mjs";
import { ended, eventually } from "./waits.mjs";
import { hubTicks, TICKS_PRELOAD } from "./hub-ticks.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/, "");

// Bind :0, read what the OS handed us, release. Tiny TOCTOU window between close and the
// hub's bind is the standard price; suites start hubs seconds apart, collisions are vanishingly
// rare compared with the old shared 4xxxx literals that colliding lanes hit every release run.
export function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => (port ? resolve(port) : reject(new Error("freePort: OS assigned no port"))));
    });
  });
}

// A suite that throws or exits before stop() must not leave its hubs running.
const running = new Set();
process.on("exit", () => { for (const proc of running) proc.kill("SIGKILL"); });

// ticks: the hub's timed work runs only when the test calls hub.tick(name); see hub-ticks.mjs.
export async function startTestHub({ port, env = {}, dir = null, ticks = false, ahead = 0 } = {}) {
  if (!port) port = await freePort();
  const ownsDir = !dir;
  const d = dir || mkdtempSync(join(tmpdir(), "trantor-hub-"));
  mkdirSync(join(d, ".agent-bus"), { recursive: true });
  const proc = spawn("node", [...(ticks ? ["--import", TICKS_PRELOAD] : []), join(ROOT, "hub.mjs")], {
    // RELAY_AUTH pinned "off" (not inherited, not the hub default) so non-auth suites keep the
    // old ergonomics under enforce-by-default (#11368); a suite's explicit RELAY_AUTH still wins.
    env: { ...drillEnv(), RELAY_DATA_DIR: d, HOME: d, RELAY_PORT: String(port), PORT: String(port), TRANTOR_NO_UPDATE_CHECK: "1", RELAY_AUTH: "off", ...(ticks && { TRANTOR_TEST_CLOCK_AHEAD: String(ahead) }), ...env },
    stdio: ["ignore", "ignore", "pipe", ...(ticks ? ["ipc"] : [])],
  });
  running.add(proc);
  proc.once("exit", () => running.delete(proc));
  let stderrBuf = "";
  proc.stderr.on("data", (x) => (stderrBuf += String(x)));
  const base = `http://127.0.0.1:${port}`;
  const gone = () => proc.exitCode !== null || proc.signalCode !== null;
  await eventually(async () => gone() || (await fetch(`${base}/health`)).ok, "the test hub to accept requests");
  if (gone()) throw new Error(`test hub exited before accepting requests:\n${stderrBuf.slice(-500)}`);
  const stop = async () => {
    proc.kill();
    // Not a wait for a result: a hub that ignores SIGTERM is killed so it cannot outlive the suite.
    const hard = setTimeout(() => proc.kill("SIGKILL"), 5000);
    await ended(proc);
    clearTimeout(hard);
    if (ownsDir) { try { rmSync(d, { recursive: true, force: true }); } catch {} }
  };
  const hub = { base, proc, stop, dir: d, get stderr() { return stderrBuf; } };
  return ticks ? Object.defineProperties(hub, Object.getOwnPropertyDescriptors(hubTicks(proc, ahead))) : hub;
}
