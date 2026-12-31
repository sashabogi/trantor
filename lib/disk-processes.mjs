import { ancestorSet, pathSet, hasAncestor } from './disk-paths.mjs';
import * as fs from "node:fs";
import { join, isAbsolute, resolve } from "node:path";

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

// One bounded process snapshot per scan, never a recursive lsof +D per folder.
export function pathActivity(d, path) {
  if (!path) return "";
  const root = resolve(path);
  try {
    if (!d.activity && d.nativeLinux) {
      const paths = [], buildPaths = [];
      for (const pid of fs.readdirSync("/proc").filter(p => /^\d+$/.test(p))) {
        try {
          const cwd = fs.readlinkSync(`/proc/${pid}/cwd`);
          const args = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
          paths.push(cwd, ...args.filter(isAbsolute));
          if (/(?:^|\/)(?:xcodebuild|cargo|rustc|swift-build|simctl)$/.test(args[0] || "")) buildPaths.push(cwd, ...args.filter(isAbsolute));
          for (const fd of fs.readdirSync(`/proc/${pid}/fd`)) {
            try { paths.push(fs.readlinkSync(`/proc/${pid}/fd/${fd}`)); }
            catch (error) { if (error.code !== "ENOENT") throw error; }
          }
        } catch (error) { if (!["ENOENT", "ESRCH"].includes(error.code)) throw error; }
      }
      d.activity = { paths, buildPaths };
    }
    if (!d.activity) {
      const table = d.exec("ps", ["-axo", "pid=,command="]);
      if (table.status !== 0) throw Error("cannot read process table");
      const builders = String(table.stdout).split("\n").filter(line => /(?:^|[\s/])(xcodebuild|cargo|rustc|swift-build|simctl)(?:\s|$)/.test(line));
      const pids = builders.map(line => /^\s*(\d+) /.exec(line)?.[1]).filter(Boolean);
      const paths = d.cwds();
      let buildPaths = [];
      if (pids.length) {
        const result = d.exec("lsof", ["-a", "-p", pids.join(","), "-Fn"]);
        if (result.status !== 0) throw Error("cannot locate build processes");
        buildPaths = String(result.stdout).split("\n").filter(l => l.startsWith("n/")).map(l => l.slice(1));
        // Absolute targets in commands also protect output before its first file is opened.
        for (const line of builders) buildPaths.push(...(line.match(/\/[^\s"']+/g) || []));
      }
      const opened = d.exec("lsof", ["-Fn"]);
      if (opened.status !== 0 && !(opened.status === 1 && !opened.stderr)) throw Error("cannot read open files");
      d.activity = { paths: [...paths, ...String(opened.stdout).split("\n").filter(l => l.startsWith("n/")).map(l => l.slice(1))], buildPaths };
    }
    d.activity.used ||= ancestorSet(d.activity.paths);
    d.activity.buildUses ||= ancestorSet(d.activity.buildPaths);
    d.activity.buildRoots ||= pathSet(d.activity.buildPaths);
    if (d.activity.used.has(root)) return "live process uses output";
    if (d.activity.buildUses.has(root) || hasAncestor(d.activity.buildRoots, root)) return "build running in this folder";
    return "";
  } catch (error) { return `unknown folder activity: ${error.message}`; }
}
