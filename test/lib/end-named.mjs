// Ends every process whose command line names `dir`, a suite's own temp folder. For helpers that are detached
// on purpose (the turn watchdog), which no child handle or process group of the suite reaches.
import { execFileSync } from "node:child_process";

export function endProcessesNaming(dir) {
  const rows = execFileSync("ps", ["-A", "-ww", "-o", "pid=,args="], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  const ended = [];
  for (const row of rows.split("\n")) {
    const [, pid, args] = /^\s*(\d+)\s+(.*)$/.exec(row) || [];
    if (!pid || Number(pid) === process.pid || !args.includes(dir)) continue;
    try { process.kill(Number(pid), "SIGKILL"); ended.push(Number(pid)); } catch {}
  }
  return ended;
}
