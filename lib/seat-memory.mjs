import { spawnSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { providerForModel } from "./fitness.mjs";

export function memorySize(value, name) {
  if (!/^[1-9]\d*(?:[KMGT])?$/.test(String(value))) {
    throw new Error(`${name} must be a positive byte count or size such as 8G`);
  }
  return String(value);
}

export function seatMemoryPlan(config = {}, agent = "", model = "", platform = process.platform) {
  if (platform !== "linux") return null;
  const limits = config.seatMemory || {};
  if (!existsSync("/run/systemd/system") && !limits.required) return null;
  const provider = providerForModel(agent, model);
  const max = memorySize(limits.providers?.[provider] ?? limits.default ?? "8G", "seatMemory limit");
  return { max, manager: process.getuid?.() === 0 ? "--system" : "--user" };
}

const quote = value => "'" + String(value).replaceAll("'", "'\"'\"'") + "'";

export function runSeatTurnSync(shell, options, plan, marker, session) {
  if (!plan) return spawnSync("/bin/bash", ["-c", shell], options);
  const unit = `trantor-seat-${String(session).replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 80)}-${randomUUID()}.scope`;
  rmSync(marker, { force: true });
  const args = [plan.manager, "--scope", "--quiet", "--no-ask-password", `--unit=${unit}`,
    "--slice=trantor-seats.slice", "--property=MemoryAccounting=yes", `--property=MemoryMax=${plan.max}`,
    "--property=MemorySwapMax=0", "--property=OOMPolicy=kill", "--",
    "/bin/bash", "-c", `: > ${quote(marker)}\n${shell}`];
  const result = spawnSync("systemd-run", args, options);
  const started = existsSync(marker);
  rmSync(marker, { force: true });
  const control = args => spawnSync("systemctl", [plan.manager, ...args, unit], {
    env: options.env, encoding: "utf8", timeout: 5000, maxBuffer: 65536,
  });
  // Failed scopes stay loaded until reset; do not use --collect before reading their OOM result.
  let state;
  const deadline = Date.now() + 1000;
  do {
    state = control(["show", "--property=Result", "--property=MemoryPeak"]);
    if (/^Result=oom-kill$/m.test(state.stdout || "") || !started || result.status === 0) break;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  } while (Date.now() < deadline);
  const oom = /^Result=oom-kill$/m.test(state.stdout || "");
  result.memoryFailure = oom ? { reason: "out-of-memory", evidence: `${unit}: out of memory; MemoryMax=${plan.max}` }
    : !started ? { reason: "memory-isolation", evidence: `${unit}: memory scope could not start; agent was not launched` }
    : null;
  result.memoryScope = { unit, max: plan.max, peak: /^MemoryPeak=(\d+)$/m.exec(state.stdout || "")?.[1] || null };
  if (result.memoryFailure) result.status = oom ? 137 : 1;
  // Release after the runner drains its scrubbers; stopping now would discard buffered output.
  result.releaseMemoryScope = () => {
    control(["kill", "--signal=KILL", "--kill-whom=all"]);
    control(["stop"]);
    control(["reset-failed"]);
  };
  return result;
}

export function memoryUnits(config = {}) {
  const limits = config.seatMemory || {};
  const herdr = memorySize(limits.herdrMax ?? "4G", "seatMemory.herdrMax");
  const total = memorySize(limits.totalMax ?? "24G", "seatMemory.totalMax");
  return {
    "herdr.service.d/50-memory.conf": `[Service]\nMemoryAccounting=yes\nMemoryMax=${herdr}\nMemorySwapMax=0\n`,
    "trantor-seats.slice": `[Unit]\nDescription=Trantor seat memory budget\n\n[Slice]\nMemoryAccounting=yes\nMemoryMax=${total}\nMemorySwapMax=0\n`,
  };
}
