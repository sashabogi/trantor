// Files are written beside their place as <name>.<pid>.tmp and then renamed. A full disk or a kill leaves them.
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

export const running = pid => {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; }
};

export function discard(path) {
  try { rmSync(path, { force: true }); } catch {}
}

/// Call it before the first write: by then one with the own pid is from an earlier process too.
export function removeLeftovers(dir, isOurs = () => true) {
  let names;
  try { names = readdirSync(dir); } catch { return; }
  for (const name of names) {
    const [, base, pid] = /^(.+)\.(\d+)\.tmp$/.exec(name) || [];
    if (!base || !isOurs(base) || (Number(pid) !== process.pid && running(Number(pid)))) continue;
    discard(join(dir, name));
  }
}
