import { closeSync, existsSync, fsyncSync, linkSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hostname } from "node:os";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { validateCapture } from "./bundle.mjs";

export function readReceipt(source) {
  const path = join(source, "handoff.json");
  return existsSync(path) ? validateCapture(JSON.parse(readFileSync(path, "utf8")), "handoff") : null;
}

export function writeReceipt(source, receipt) {
  const path = join(source, "handoff.json");
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    const fd = openSync(temp, "wx", 0o600);
    try { writeFileSync(fd, JSON.stringify(receipt, null, 2) + "\n"); fsyncSync(fd); }
    finally { closeSync(fd); }
    renameSync(temp, path);
  } finally { rmSync(temp, { force: true }); }
}

export function lockBundle(source) {
  const path = join(source, "handoff.lock");
  const token = randomUUID();
  const owner = { pid: process.pid, host: hostname(), token };
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const candidate = `${path}.${process.pid}.${token}.tmp`;
      try {
        const fd = openSync(candidate, "wx", 0o600);
        try { writeFileSync(fd, JSON.stringify(owner)); fsyncSync(fd); } finally { closeSync(fd); }
        // Publish a fully written owner atomically; a crash cannot leave an empty lock.
        linkSync(candidate, path);
      } finally { rmSync(candidate, { force: true }); }
      return () => {
        if (JSON.parse(readFileSync(path, "utf8")).token === token) rmSync(path);
      };
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      const previous = readFileSync(path, "utf8");
      let lock;
      try { lock = JSON.parse(previous); } catch { throw new Error("Invalid handoff.lock; check for an active hand-off before removing it"); }
      if (lock.host !== hostname() || !Number.isInteger(lock.pid) || lock.pid <= 0) throw new Error("Bundle locked on another host or by an unknown owner");
      const probe = spawnSync("ps", ["-p", String(lock.pid), "-o", "pid="], { encoding: "utf8" });
      if (probe.error || probe.status !== 1 || probe.stdout.trim()) throw new Error(`Bundle locked by process ${lock.pid}`);
      if (readFileSync(path, "utf8") === previous) rmSync(path);
    }
  }
  throw new Error("Could not acquire handoff.lock");
}
