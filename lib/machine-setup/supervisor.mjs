import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync, renameSync, rmSync, openSync, closeSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function restartDelay(failures) { return Math.min(60_000, 1000 * 2 ** Math.min(failures, 6)); }
export function startSupervisor({ home = process.env.HOME, spawnChild = spawn, probe = spawnSync, now = Date.now, schedule = setInterval, cancel = clearInterval } = {}) {
  if (process.getuid?.() === 0) throw new Error("The machine supervisor must run as the ordinary account.");
  const bus = join(home, ".agent-bus"), directory = join(home, ".local/share/trantor-machine");
  mkdirSync(bus, { recursive: true, mode: 0o700 });
  const lock = join(bus, "machine-supervisor.pid"), status = join(bus, "machine-supervisor.json");
  const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
  try { closeSync(openSync(lock, "wx", 0o600)); }
  catch (error) {
    if (error.code !== "EEXIST") throw error;
    const pid = Number(readFileSync(lock, "utf8"));
    if (pid > 1 && alive(pid)) throw new Error("The machine supervisor is already running.");
    rmSync(lock); closeSync(openSync(lock, "wx", 0o600));
  }
  writeFileSync(lock, String(process.pid));
  const env = { ...process.env, HOME: home, AGENT_BUS_DIR: bus };
  const cli = join(home, ".local/lib/node_modules/trantor/bin");
  const rows = new Map();
  const retiring = new Set();
  let stopped = false;
  function definitions() {
    const projects = JSON.parse(readFileSync(join(directory, "projects.json"), "utf8"));
    if (!Array.isArray(projects) || projects.some(p => (!/^[a-z0-9][a-z0-9_.-]{0,79}$/i.test(p) || p.includes("..")))) throw new Error("Invalid machine supervisor projects.");
    return [
      { id: "herdr", command: join(home, ".local/bin/herdr"), args: ["server"] },
      { id: "guardian", command: process.execPath, args: [join(cli, "resource-guardian.mjs"), "run"] },
      ...projects.map(project => ({ id: `heartbeat:${project}`, command: process.execPath, args: [join(cli, "machine.mjs"), "heartbeat", "run", project] })),
    ];
  }
  function launch(spec, row) {
    if (spec.id === "herdr") {
      const result = probe(spec.command, ["status"], { encoding: "utf8", timeout: 3000, env });
      if (result.status === 0 && /status:\s*running/.test(result.stdout)) { row.external = true; row.next = now() + 5000; return; }
    }
    row.external = false;
    const log = openSync(join(bus, `machine-${spec.id.replaceAll(":", "-")}.log`), "a", 0o600);
    let child;
    try { child = spawnChild(spec.command, spec.args, { env, cwd: home, detached: true, stdio: ["ignore", log, log] }); }
    finally { closeSync(log); }
    row.child = child; row.startedAt = now();
    let ended = false;
    const endedChild = () => {
      if (ended) return;
      ended = true;
      row.child = null;
      if (now() - row.startedAt > 60_000) row.failures = 0;
      row.next = now() + restartDelay(row.failures++);
      publish();
    };
    child.once("error", endedChild); child.once("exit", endedChild);
  }
  function publish() {
    if (stopped) return;
    const children = Object.fromEntries([...rows].map(([id, row]) => [id, { pid: row.child?.pid ?? null, external: !!row.external, next: row.next }]));
    const heartbeat = Object.keys(children).find(id => id.startsWith("heartbeat:"));
    if (heartbeat) children.heartbeat = children[heartbeat];
    writeFileSync(status + ".tmp", JSON.stringify({ pid: process.pid, updatedAt: now(), children }) + "\n", { mode: 0o600 });
    renameSync(status + ".tmp", status);
  }
  function stopChild(child) {
    return new Promise(resolve => {
      const kill = signal => { try { process.kill(-child.pid, signal); } catch { /* Already exited. */ } };
      const force = setTimeout(() => { kill("SIGKILL"); resolve(); }, 3000);
      child.once("exit", () => { clearTimeout(force); resolve(); });
      kill("SIGTERM");
    });
  }
  function tick() {
    if (stopped) return;
    const specs = definitions(), wanted = new Set(specs.map(spec => spec.id));
    for (const [id, row] of rows) {
      if (wanted.has(id)) continue;
      rows.delete(id);
      if (row.child) {
        const work = stopChild(row.child).finally(() => retiring.delete(work));
        retiring.add(work);
      }
    }
    for (const spec of specs) {
      let row = rows.get(spec.id);
      if (!row) { row = { failures: 0, next: 0, child: null }; rows.set(spec.id, row); }
      if (!row.child && now() >= row.next) launch(spec, row);
    }
    publish();
  }
  const timer = schedule(tick, 5000);
  try { tick(); } catch (error) { cancel(timer); rmSync(lock, { force: true }); throw error; }
  return async function stop() {
    stopped = true; cancel(timer);
    const children = [...rows.values()].flatMap(row => row.child ? [row.child] : []);
    await Promise.all([...retiring, ...children.map(stopChild)]);
    rmSync(status, { force: true }); rmSync(lock, { force: true });
  };
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const stop = startSupervisor();
    for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.once(signal, () => { void stop().then(() => process.exit(0)); });
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
