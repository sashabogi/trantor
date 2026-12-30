import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync, renameSync, rmSync, openSync, closeSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function restartDelay(failures) { return Math.min(60_000, 1000 * 2 ** Math.min(failures, 6)); }

// #18985: a supervisor that dies without stop() (SIGKILL, crash, launchd kill) leaves its
// detached children behind; reparented to 1, they keep beating the old version forever and the
// next supervisor starts a second set next to them. So a starting supervisor first ends what its
// dead predecessor left, and each child ends itself when its parent is gone (machine-heartbeat).
export function startSupervisor({ home = process.env.HOME, spawnChild = spawn, probe = spawnSync, now = Date.now, schedule = setInterval, cancel = clearInterval,
  uid = process.getuid?.() ?? -1, signal = (pid, sig) => process.kill(pid, sig), graceMs = 2000, stopGraceMs = 3000 } = {}) {
  if (process.getuid?.() === 0) throw new Error("The machine supervisor must run as the ordinary account.");
  const bus = join(home, ".agent-bus"), directory = join(home, ".local/share/trantor-machine");
  mkdirSync(bus, { recursive: true, mode: 0o700 });
  const lock = join(bus, "machine-supervisor.pid"), status = join(bus, "machine-supervisor.json");
  const alive = pid => { try { signal(pid, 0); return true; } catch { return false; } };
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
  let rolling = null;
  function definitions() {
    const projects = JSON.parse(readFileSync(join(directory, "projects.json"), "utf8"));
    if (!Array.isArray(projects) || projects.some(p => (!/^[a-z0-9][a-z0-9_.-]{0,79}$/i.test(p) || p.includes("..")))) throw new Error("Invalid machine supervisor projects.");
    return [
      { id: "herdr", command: join(home, ".local/bin/herdr"), args: ["server"] },
      { id: "guardian", command: process.execPath, args: [join(cli, "resource-guardian.mjs"), "run"] },
      ...projects.map(project => ({ id: `heartbeat:${project}`, command: process.execPath, args: [join(cli, "machine.mjs"), "heartbeat", "run", project] })),
    ];
  }
  // The command-line shapes this supervisor launches, matched loosely on the command text so a
  // renamed node install or an old generation still reads as ours. herdr is never matched: agents
  // live in it and it must survive every reap and restart.
  const guardianCommand = /(?:^|[/\s])resource-guardian\.mjs run(?:\s|$)/;
  const heartbeatCommand = project => new RegExp(`(?:^|[/\\s])machine\\.mjs heartbeat run ${project}(?:\\s|$)`);
  function processRows() {
    const r = probe("ps", ["-axo", "pid=,ppid=,uid=,command="], { encoding: "utf8", timeout: 5000 });
    if (r.status !== 0 && !r.stdout) return [];
    return String(r.stdout || "").split("\n").map(line => {
      const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/);
      return match ? { pid: Number(match[1]), parent: Number(match[2]), uid: Number(match[3]), command: match[4] } : null;
    }).filter(Boolean);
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
      const kill = sig => { try { signal(-child.pid, sig); } catch { try { signal(child.pid, sig); } catch { /* Already exited. */ } } };
      const force = setTimeout(() => { kill("SIGKILL"); resolve(); }, stopGraceMs);
      child.once("exit", () => { clearTimeout(force); resolve(); });
      kill("SIGTERM");
    });
  }
  // End what a dead predecessor left. The pids from its status file are validated by command line
  // and uid before any signal; generations older than the file are caught by sweeping for our
  // child commands reparented to 1 under our account.
  function reapPredecessor() {
    const specs = definitions();
    const projects = specs.filter(spec => spec.id.startsWith("heartbeat:")).map(spec => spec.id.slice("heartbeat:".length));
    const matchesChild = command => guardianCommand.test(command) || projects.some(project => heartbeatCommand(project).test(command));
    let rowsNow = null;
    const byPid = pid => {
      rowsNow ??= processRows();
      return rowsNow.find(row => row.pid === pid);
    };
    const candidates = new Set();
    let previous = null;
    try { previous = JSON.parse(readFileSync(status, "utf8")); }
    catch (error) { if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error; }
    for (const [id, child] of Object.entries(previous?.children || {})) {
      const pid = Number(child?.pid);
      if (!(pid > 1)) continue;
      const row = byPid(pid);
      if (!row || row.uid !== uid) continue;
      if (id === "guardian" ? guardianCommand.test(row.command) : id.startsWith("heartbeat:") && heartbeatCommand(id.slice("heartbeat:".length)).test(row.command)) candidates.add(pid);
    }
    for (const row of processRows()) {
      if (row.parent !== 1 || row.uid !== uid || !matchesChild(row.command)) continue;
      candidates.add(row.pid);
    }
    if (!candidates.size) return;
    for (const pid of candidates) { try { signal(-pid, "SIGTERM"); } catch { try { signal(pid, "SIGTERM"); } catch { /* gone */ } } }
    setTimeout(() => {
      for (const pid of candidates) if (alive(pid)) { try { signal(-pid, "SIGKILL"); } catch { try { signal(pid, "SIGKILL"); } catch { /* gone */ } } }
    }, graceMs).unref?.();
  }
  // The installed CLI changed under us (npm install -g). Wait until its package.json holds still
  // for 30 s — an install writes in passes — then restart the guardian and the heartbeats, one
  // after the other, so children run the new version. herdr is never restarted.
  const pkg = join(home, ".local/lib/node_modules/trantor/package.json");
  const cliPackage = () => {
    try { return { version: String(JSON.parse(readFileSync(pkg, "utf8")).version || ""), mtime: statSync(pkg).mtimeMs }; }
    catch { return null; }
  };
  let baseline = cliPackage();
  let update = null;
  async function rollingRestart(version) {
    for (const spec of definitions().filter(spec => spec.id !== "herdr")) {
      const row = rows.get(spec.id);
      if (!row?.child) continue;
      const child = row.child;
      row.child = null;
      await stopChild(child);
      if (stopped) return;
      launch(spec, row);
      publish();
    }
    baseline = { version, mtime: update?.mtime ?? 0 };
    update = null;
  }
  function watchVersion() {
    if (stopped || rolling) return;
    const current = cliPackage();
    if (!current?.version || (baseline && current.version === baseline.version && current.mtime === baseline.mtime)) { update = null; return; }
    if (baseline && current.version === baseline.version) { update = null; return; }
    if (!update || update.mtime !== current.mtime) { update = { version: current.version, mtime: current.mtime, since: now() }; return; }
    if (now() - update.since < 30_000) return;
    rolling = rollingRestart(current.version).finally(() => { rolling = null; });
  }
  function tick() {
    if (stopped || rolling) return;
    watchVersion();
    // watchVersion may have started a rolling restart; its synchronous prefix already detached
    // a child, so a second look at the rows here would relaunch what was just stopped.
    if (stopped || rolling) return;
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
  try { reapPredecessor(); tick(); } catch (error) { cancel(timer); rmSync(lock, { force: true }); throw error; }
  return async function stop() {
    stopped = true; cancel(timer);
    if (rolling) await rolling;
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
