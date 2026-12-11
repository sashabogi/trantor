#!/usr/bin/env node
// #15736: a seat worktree with a pnpm lockfile and no node_modules gets its deps installed — pnpm
// when the machine has it, else npx pnpm@<packageManager or 9> — capped, reporting failure.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { depsInstallPlan, installSeatDeps } from "../../lib/seat-worktree.mjs";

let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}${extra ? `\n        ${extra}` : ""}`); }
};
console.log("# seat deps install (#15736)");

const tmp = mkdtempSync(join(tmpdir(), "seat-deps-"));
const repo = (name, { lock = true, pkg = {}, modules = false } = {}) => {
  const d = join(tmp, name);
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, "package.json"), JSON.stringify({ name, ...pkg }));
  if (lock) writeFileSync(join(d, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  if (modules) mkdirSync(join(d, "node_modules"));
  return d;
};
const env = { PATH: process.env.PATH };
const flags = ["install", "--frozen-lockfile", "--ignore-scripts"];

ok("no lockfile → skipped", depsInstallPlan(repo("nolock", { lock: false }), { env, hasPnpm: true }).skip === "no pnpm-lock.yaml");
ok("node_modules present → skipped", depsInstallPlan(repo("has", { modules: true }), { env, hasPnpm: true }).skip === "node_modules present");
ok("opt-out env → skipped", Boolean(depsInstallPlan(repo("opt"), { env: { ...env, TRANTOR_NO_DEPS_INSTALL: "1" }, hasPnpm: true }).skip));
const withPnpm = depsInstallPlan(repo("pn"), { env, hasPnpm: true });
ok("pnpm present → pnpm install --frozen-lockfile --ignore-scripts", withPnpm.cmd === "pnpm" && withPnpm.args.join(" ") === flags.join(" "), JSON.stringify(withPnpm));
const npx9 = depsInstallPlan(repo("np9"), { env, hasPnpm: false });
ok("no pnpm, no packageManager → npx -y pnpm@9", npx9.cmd === "npx" && npx9.args.join(" ") === ["-y", "pnpm@9", ...flags].join(" "), JSON.stringify(npx9));
const npxPinned = depsInstallPlan(repo("npp", { pkg: { packageManager: "pnpm@10.4.1+sha512.abc" } }), { env, hasPnpm: false });
ok("packageManager pin → npx -y pnpm@10.4.1", npxPinned.args[1] === "pnpm@10.4.1", JSON.stringify(npxPinned));
const npxYarn = depsInstallPlan(repo("npy", { pkg: { packageManager: "yarn@4.0.0" } }), { env, hasPnpm: false });
ok("non-pnpm packageManager → default pnpm@9", npxYarn.args[1] === "pnpm@9", JSON.stringify(npxYarn));

// A fake pnpm on PATH stands in for the real install, so the drill needs no network.
const bin = join(tmp, "bin");
mkdirSync(bin);
const fake = (name, body) => { const p = join(bin, name); writeFileSync(p, `#!/bin/sh\n${body}\n`); chmodSync(p, 0o755); return p; };
fake("pnpm-good", 'echo "$@" > args.txt; mkdir -p node_modules');
fake("pnpm-bad", 'echo "ERR_PNPM_OUTDATED_LOCKFILE lockfile out of date" >&2; exit 1');
fake("pnpm-slow", "sleep 5");

const good = repo("good");
const r1 = await installSeatDeps(good, { env, plan: { cmd: join(bin, "pnpm-good"), args: flags } });
ok("install succeeds and node_modules appears", r1.ok && existsSync(join(good, "node_modules")), JSON.stringify(r1));
ok("second call sees node_modules and skips", (await installSeatDeps(good, { env })).skipped === "node_modules present");

const bad = await installSeatDeps(repo("bad"), { env, plan: { cmd: join(bin, "pnpm-bad"), args: flags } });
ok("failure is reported with exit code and last stderr line", !bad.ok && /exit 1: ERR_PNPM_OUTDATED_LOCKFILE/.test(bad.reason), JSON.stringify(bad));

const t0 = Date.now();
const slow = await installSeatDeps(repo("slow"), { env, capMs: 300, plan: { cmd: join(bin, "pnpm-slow"), args: flags } });
ok("a hung install is killed at the cap", !slow.ok && /cap/.test(slow.reason) && Date.now() - t0 < 4000, JSON.stringify(slow));

const missing = await installSeatDeps(repo("missing"), { env, plan: { cmd: join(bin, "no-such-pnpm"), args: flags } });
ok("a missing binary is a failure, not a throw", !missing.ok && Boolean(missing.reason), JSON.stringify(missing));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
