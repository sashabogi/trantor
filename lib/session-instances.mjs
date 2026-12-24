// MCP has no harness session_id. Record its process family before its first hub call so the
// SessionStart hook can spare siblings when claiming a baton. Start times reject reused PIDs.
import { mkdirSync, readdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { busDir } from "./project.mjs";

export function processFamily(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return null;
  try {
    const fields = execFileSync("ps", ["-o", "ppid=,lstart=", "-p", String(pid)],
      // One clock and one language, whoever asks: the start time is compared between processes (#17989).
      { encoding: "utf8", timeout: 1000, env: { ...process.env, LC_ALL: "C", TZ: "UTC" } }).trim().split(/\s+/);
    const ppid = Number(fields.shift());
    return ppid > 0 && fields.length ? { ppid, start: fields.join(" ") } : null;
  } catch { return null; }
}

/** true or false, or null when one of them cannot be read. A record from before UTC may hold the local time. */
export function sameStart(recorded, seen) {
  if (!recorded || !seen) return null;
  if (recorded === seen) return true;
  const now = Date.parse(`${seen} UTC`);
  const then = [Date.parse(`${recorded} UTC`), Date.parse(recorded)].filter(Number.isFinite);
  return Number.isFinite(now) && then.length ? then.includes(now) : null;
}

export function recordSessionInstance(session, instanceId, { directory = busDir(), pid = process.pid, inspect = processFamily } = {}) {
  const child = inspect(pid);
  const parent = child && inspect(child.ppid);
  if (!parent) return () => {};
  const dir = join(directory, "session-instances", String(child.ppid));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${pid}.json`);
  writeFileSync(file, JSON.stringify({ session, instanceId, pid, start: child.start, parentStart: parent.start }), { mode: 0o600 });
  return () => rmSync(file, { force: true });
}

export function sameSessionInstances(session, { directory = busDir(), pid = process.pid, inspect = processFamily } = {}) {
  let child = inspect(pid);
  // Hooks may run beneath a shell wrapper; stop at the nearest registered MCP parent.
  for (let depth = 0; child && child.ppid > 1 && depth < 8; depth++) {
    const parentPid = child.ppid;
    const parent = inspect(parentPid);
    if (!parent) break;
    const dir = join(directory, "session-instances", String(parentPid));
    let files;
    try { files = readdirSync(dir); } catch { files = []; }
    const ids = [];
    for (const file of files) {
      if (!/^\d+\.json$/.test(file)) continue;
      let entry;
      try { entry = JSON.parse(readFileSync(join(dir, file), "utf8")); } catch { continue; }
      if (entry.session !== session || !sameStart(entry.parentStart, parent.start)) continue;
      const live = inspect(entry.pid);
      if (live?.ppid === parentPid && sameStart(entry.start, live.start)) ids.push(entry.instanceId);
    }
    if (ids.length) return ids;
    child = parent;
  }
  return [];
}
