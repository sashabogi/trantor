#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, utimesSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { buildPatrolReport, reapStaleArtifacts, runPatrol } from "../../bin/patrol.mjs";
import { drillEnv } from "../drill-env.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/, "");
let pass = 0, fail = 0;
const ok = (name, cond, detail = "") => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${detail ? " — " + detail : ""}`); }
};

console.log("# trantor patrol tests");

const inv = {
  rows: [
    { project: "alpha", kind: "cmux", agent: "codex", handle: "pane-a" },
    { project: "alpha", kind: "cmux", agent: "kimi", handle: "pane-stale" },
    { project: "beta", kind: "cmuxws", agent: "_workspace", handle: "ws-dead" },
    { project: "", kind: "win", agent: "legacy", handle: "11" },
  ],
  runners: [
    { pid: 101, agent: "codex", dir: "/work/alpha", model: "cli-default" },
    { pid: 202, agent: "deepseek", dir: "/work/alpha", model: "deepseek/deepseek-v4-pro" },
    { pid: 203, agent: "qwen", dir: "/work/alpha", model: "deepseek/deepseek-v4-flash" },
    { pid: 303, agent: "legacy", dir: "/work/legacyproj" },
    { pid: 404, agent: "mystery", dir: "" },
  ],
  workspaces: [
    { id: "ws-alpha", title: "trantor:alpha" },
    { id: "ws-gamma", title: "trantor:gamma" },
    { id: "notes", title: "personal notes" },
  ],
};

const report = buildPatrolReport(inv);
ok("projects are grouped from rows, runners, and trantor workspaces", ["", "alpha", "beta", "gamma", "legacyproj"].every(p => report.projects[p]));
ok("live runner without tracking row is an orphan", report.orphans.some(o => o.type === "live-runner-without-row" && o.project === "alpha" && o.agent === "deepseek"));
ok("workspace without a live runner is an orphan", report.orphans.some(o => o.type === "workspace-without-live-runner" && o.project === "gamma"));
ok("dead tracking row is an orphan", report.orphans.some(o => o.type === "dead-tracking-row" && o.project === "alpha" && o.agent === "kimi"));
ok("legacy rows and unparseable runners are ambiguous", report.ambiguous.some(a => a.type === "legacy-tracking-row") && report.ambiguous.some(a => a.type === "runner-without-project"));
ok("a live provider seat on another provider's model raises a warning", report.warnings.some(w => w.type === "seat-model-provider-mismatch" && w.agent === "qwen" && w.expectedProvider === "qwen"));
ok("a provider seat on its own provider does not warn", !report.warnings.some(w => w.agent === "deepseek"));
// #13474: a subscription-labelled seat (also with a -N suffix) running metered deepseek warns.
const meter = buildPatrolReport({ runners: [
  { pid: 601, agent: "kimi-13", dir: "/work/alpha", model: "deepseek/deepseek-v4-flash" },
  { pid: 602, agent: "codex", dir: "/work/alpha", model: "deepseek/deepseek-v4-pro" },
  { pid: 603, agent: "codex", dir: "/work/alpha", model: "cli-default" },
  { pid: 604, agent: "claude-4", dir: "/work/alpha", model: "deepseek/deepseek-v4-flash", modelSource: "cli-default" },
] });
ok("a codex or kimi label on metered deepseek warns (#13474)", meter.warnings.filter(w => w.type === "seat-model-provider-mismatch").map(w => w.pid).join() === "601,602");
ok("a CLI-default seat never warns even when a stale model string is present", !meter.warnings.some(w => w.pid === 604));
ok("json shape is stable", report.projects.alpha.counts.rows === 2 && Array.isArray(report.orphans) && Array.isArray(report.ambiguous) && Array.isArray(report.reaped));

const herdrRows = [
  { project: "alpha-site", kind: "herdrws", agent: "__ws__", handle: "w9" },
  { project: "alpha-site", kind: "orch", agent: "__orch__", handle: "w9:p1G" },
];
for (const [name, herdr, dead, unknown] of [
  ["live", { workspaces: ["w9"], panes: ["w9:p1G"] }, 0, 0],
  ["gone", { workspaces: [], panes: [] }, 2, 0],
  ["unavailable", null, 0, 2],
  ["workspace unavailable", { workspaces: null, panes: ["w9:p1G"] }, 0, 1],
  ["pane unavailable", { workspaces: ["w9"], panes: null }, 0, 1],
  ["pane gone", { workspaces: ["w9"], panes: [] }, 1, 0],
]) {
  const result = buildPatrolReport({ rows: herdrRows, herdr });
  ok(`herdr tracking ${name}: only proven dead rows are orphaned`, result.orphans.length === dead);
  ok(`herdr tracking ${name}: unavailable facts are ambiguous`, result.ambiguous.length === unknown);
}

const internalBus = join(tmpdir(), "trantor-patrol-bus", ".agent-bus");
const internal = buildPatrolReport({
  runners: [{ pid: 505, agent: "claude", dir: join(internalBus, "fleet") }],
}, [], { bus: internalBus });
ok("bus-internal runners are listed but never flagged", internal.projects.fleet.counts.runners === 1 && internal.orphans.length === 0 && internal.ambiguous.length === 0);

const dir = mkdtempSync(join(tmpdir(), "trantor-patrol-"));
try {
  const bus = join(dir, ".agent-bus");
  const seats = join(bus, "seats");
  mkdirSync(seats, { recursive: true });
  const old = new Date(Date.now() - 20 * 24 * 60 * 60 * 1000);
  const fresh = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
  for (const name of ["alpha-codex.sh", "alpha-kimi.sh", "fresh-dead.sh"]) writeFileSync(join(seats, name), "#!/bin/bash\n");
  utimesSync(join(seats, "alpha-codex.sh"), old, old);
  utimesSync(join(seats, "alpha-kimi.sh"), old, old);
  utimesSync(join(seats, "fresh-dead.sh"), fresh, fresh);
  writeFileSync(join(bus, "kimi-startup-kimi_alpha.txt.consumed"), "old consumed");
  writeFileSync(join(bus, "kimi-startup-kimi_alpha.txt"), "old active");
  writeFileSync(join(bus, "kimi-startup-kimi_beta.txt.consumed"), "fresh consumed");
  utimesSync(join(bus, "kimi-startup-kimi_alpha.txt.consumed"), old, old);
  utimesSync(join(bus, "kimi-startup-kimi_alpha.txt"), old, old);
  utimesSync(join(bus, "kimi-startup-kimi_beta.txt.consumed"), fresh, fresh);

  const reaped = reapStaleArtifacts({ bus, runners: [{ agent: "codex", dir: "/work/alpha" }] });
  ok("reap removes only old seat scripts with no matching live runner", !existsSync(join(seats, "alpha-kimi.sh")) && existsSync(join(seats, "alpha-codex.sh")) && existsSync(join(seats, "fresh-dead.sh")));
  ok("reap removes old consumed startup stashes only", !existsSync(join(bus, "kimi-startup-kimi_alpha.txt.consumed")) && existsSync(join(bus, "kimi-startup-kimi_alpha.txt")) && existsSync(join(bus, "kimi-startup-kimi_beta.txt.consumed")));
  ok("reap reports exact removed artifacts", reaped.length === 2 && reaped.every(r => r.path));

  const fake = {
    inventory: () => inv,
    cleanDead: () => "pruned fake rows",
  };
  const json = JSON.parse(await runPatrol({ args: ["--json", "--reap"], resources: fake, env: { AGENT_BUS_DIR: bus } }));
  ok("--json includes projects, orphans, ambiguous, and reaped", json.projects.alpha && json.orphans.length > 0 && json.ambiguous.length > 0 && json.reaped.some(r => r.type === "cleanDead"));
  const human = await runPatrol({ args: [], resources: fake, env: { AGENT_BUS_DIR: bus } });
  ok("human report names project sections and counts", /project alpha/.test(human) && /orphans:/.test(human) && /ambiguous:/.test(human));

  const cli = spawnSync(process.execPath, [join(ROOT, "bin/patrol.mjs"), "--json"], {
    env: { ...drillEnv(), HOME: dir, AGENT_BUS_DIR: bus },
    encoding: "utf8",
  });
  ok("CLI exits 0 even when the resources module is absent or empty", cli.status === 0, cli.stderr || cli.stdout);
  ok("CLI prints parseable stable JSON", !!JSON.parse(cli.stdout).projects);
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
