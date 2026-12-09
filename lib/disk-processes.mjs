import * as fs from "node:fs";
import { join, isAbsolute } from "node:path";

// Linux hosts need no lsof package. Include test HOME/TMPDIR and absolute command arguments:
// a leaked test hub can use a scratch home while its cwd still points at the checkout.
export function linuxProcessPaths({ proc = "/proc", io = fs } = {}) {
  const paths = [];
  for (const pid of io.readdirSync(proc).filter(name => /^\d+$/.test(name))) {
    const dir = join(proc, pid);
    try {
      paths.push(io.readlinkSync(join(dir, "cwd")));
      paths.push(...io.readFileSync(join(dir, "cmdline"), "utf8").split("\0").filter(isAbsolute));
      for (const entry of io.readFileSync(join(dir, "environ"), "utf8").split("\0")) {
        const match = /^(?:HOME|TMPDIR|AGENT_BUS_DIR|RELAY_DATA_DIR)=(\/.*)$/.exec(entry);
        if (match) paths.push(match[1]);
      }
    } catch (error) {
      // A process may exit during the snapshot; unreadable live processes make deletion unsafe.
      if (!["ENOENT", "ESRCH"].includes(error.code)) throw error;
    }
  }
  return paths;
}
