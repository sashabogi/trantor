// #17516: `npm i -g <folder>` leaves a global trantor as a symlink to the checkout, and launchd
// starts the balances collector through it. The is-main guard compared argv[1] (still the link)
// with the realpath'd import.meta.url, so main() never ran and the job exited 0 without a log line.
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isMain } from "../../lib/is-main.mjs";
import { memoryDirectory } from "../../lib/memory-pins.mjs";
import { STATE_FILE } from "../../hooks/lib/current-state.mjs";

const root = resolve(".");
const out = join(root, ".agent-bus-out", "is-main");
mkdirSync(out, { recursive: true });
const scratch = t => {
  const dir = mkdtempSync(join(out, "case-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test("is-main compares real paths: a link to this file is main, another script is not, and nothing throws", t => {
  const dir = scratch(t);
  const checkout = join(dir, "checkout"), link = join(dir, "trantor");
  mkdirSync(join(checkout, "bin", "a b%c"), { recursive: true });
  symlinkSync(checkout, link);
  const tool = join(checkout, "bin", "tool.mjs"), spaced = join(checkout, "bin", "a b%c", "tool.mjs");
  writeFileSync(tool, "");
  writeFileSync(spaced, "");
  const url = pathToFileURL(tool).href;
  assert.equal(isMain(url, join(link, "bin", "tool.mjs")), true, "started through the linked folder");
  assert.equal(isMain(url, tool), true, "started by its real path");
  assert.equal(isMain(pathToFileURL(spaced).href, spaced), true, "URL-reserved characters in the path");
  assert.equal(isMain(url, spaced), false, "another script that merely imports this module");
  assert.equal(isMain(url, join(dir, "missing.mjs")), false, "a path that resolves to nothing");
  assert.equal(isMain(url, undefined), false, "node -e names no script");
  assert.equal(isMain(import.meta.url), true, "with argv[1] left to the process, this suite is the script node started");
  assert.equal(isMain(pathToFileURL(join(root, "lib", "is-main.mjs")).href), false, "a module another script imports is not main");
});

test("the balances agent, wake nudge, changelog section and progress hook run their main block from a linked install", t => {
  const dir = scratch(t);
  // The layout `npm i -g <folder>` leaves: <prefix>/lib/node_modules/trantor is a symlink to the checkout.
  const install = join(dir, "node_modules", "trantor");
  mkdirSync(join(dir, "node_modules"));
  symlinkSync(root, install);
  const home = join(dir, "home"), configDir = join(dir, "config"), project = join(dir, "project");
  mkdirSync(join(home, ".agent-bus"), { recursive: true });
  execFileSync("git", ["init", "-q", project]);
  mkdirSync(memoryDirectory(project, configDir), { recursive: true });
  const env = { PATH: process.env.PATH, HOME: home, AGENT_BUS_DIR: join(home, ".agent-bus"), TMPDIR: dir, CLAUDE_CONFIG_DIR: configDir,
    TRANTOR_BALANCES_UNIT: join(dir, "trantor-balances.service") };
  const start = (script, args = [], input, extra = {}) => spawnSync(process.execPath, [join(install, script), ...args],
    { encoding: "utf8", input, timeout: 20000, env: { ...env, ...extra }, cwd: dir });
  const balances = start("bin/balances-agent.mjs", ["status"]);
  assert.equal(balances.status, 0, balances.stderr);
  assert.match(balances.stdout, /(?:trantor-balances\.service|com\.trantor\.balances) not installed/);
  const wake = start("bin/wake-nudge.mjs", ["status"]);
  assert.equal(wake.status, 0, wake.stderr);
  assert.match(wake.stdout, /com\.trantor\.wake-nudge not installed/);
  const section = start("bin/changelog-section.mjs", ["0.0.1"]);
  assert.equal(section.status, 1, "main ran and refused the missing release; a skipped main exits 0");
  assert.match(section.stderr, /no CHANGELOG\.md section for "0\.0\.1"/);
  const hook = start("hooks/progress-log.mjs", [], JSON.stringify({ tool_name: "relay_task_move", cwd: project, tool_input: { id: 12, status: "doing" } }));
  assert.equal(hook.status, 0, hook.stderr);
  assert.match(readFileSync(join(memoryDirectory(project, configDir), STATE_FILE), "utf8"), /card #12 -> doing/);
  // --preserve-symlinks-main keeps import.meta.url as the link: both sides are realpath'd, so main still runs.
  const preserved = start("bin/balances-agent.mjs", ["status"], undefined, { NODE_OPTIONS: "--preserve-symlinks-main" });
  assert.equal(preserved.status, 0, preserved.stderr);
  assert.match(preserved.stdout, /not installed/);
});

test("the pre-fix guard still skips through a link, so the checks above cannot pass by accident", t => {
  const dir = scratch(t);
  const checkout = join(dir, "checkout"), link = join(dir, "trantor");
  mkdirSync(checkout);
  symlinkSync(checkout, link);
  writeFileSync(join(checkout, "old-guard.mjs"), `import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
console.log(resolve(process.argv[1]) === fileURLToPath(import.meta.url) ? "RAN" : "SKIPPED");
`);
  const old = spawnSync(process.execPath, [join(link, "old-guard.mjs")], { encoding: "utf8", timeout: 8000 });
  assert.equal(old.stdout.trim(), "SKIPPED");
});

const entryPoints = [
  "bin/advise.mjs", "bin/baton-close.mjs", "bin/cut-snapshot.mjs", "bin/drill-surface.mjs",
  "bin/duty.mjs", "bin/genesis-kickoff.mjs", "bin/helper.mjs", "bin/helper-runner.mjs",
  "bin/herdr-agent.mjs", "bin/leak-guard.mjs", "bin/migrate-dispatcher.mjs", "bin/models.mjs",
  "bin/patrol.mjs", "bin/policy-draft.mjs", "bin/profile.mjs", "bin/provider.mjs",
  "bin/release-mac.mjs", "bin/resource-guardian.mjs", "bin/seats.mjs", "bin/state-bench.mjs",
  "bin/term-run.mjs", "lib/git-guard.mjs", "lib/orchestrator-agents.mjs", "kimi/bin/baton-close.mjs",
];

// Execute each production predicate without starting its service, touching credentials, or calling herdr.
for (const entry of entryPoints) test(`${entry}: main guard supports linked installs and rejects imports`, t => {
  const dir = scratch(t), checkout = join(dir, "checkout"), link = join(dir, "linked");
  mkdirSync(checkout);
  symlinkSync(checkout, link);
  const source = readFileSync(join(root, entry), "utf8");
  const declaration = source.match(/^const (?:IS_MAIN|isMain) = (.+);$/m);
  const condition = source.split("\n").find(line => line.startsWith("if (") && /isMain\(import.meta.url\)|process.argv\[1\]/.test(line));
  const expression = declaration?.[1] ?? condition?.slice(4, condition.lastIndexOf(")"));
  assert.ok(expression, `main guard found in ${entry}`);
  // Conditions with a same-line main() call end before the body, not at that call's closing paren.
  const predicate = declaration ? expression : expression.split(/\) (?:await |process\.exit\(|main\()/)[0];
  const probe = join(checkout, "probe.mjs");
  writeFileSync(probe, `import { resolve } from "node:path";
import { realpathSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isMain } from ${JSON.stringify(pathToFileURL(join(root, "lib/is-main.mjs")).href)};
const modulePath = fileURLToPath(import.meta.url);
if (${predicate}) console.log("RAN");
`);
  for (const args of [[probe], [join(link, "probe.mjs")], ["--preserve-symlinks-main", join(link, "probe.mjs")]]) {
    const result = spawnSync(process.execPath, args, { encoding: "utf8", timeout: 8000 });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), "RAN", `${entry} through ${args.join(" ")}`);
  }
  const importer = join(checkout, "importer.mjs");
  writeFileSync(importer, 'import "./probe.mjs";\n');
  const imported = spawnSync(process.execPath, [importer], { encoding: "utf8", timeout: 8000 });
  assert.equal(imported.status, 0, imported.stderr);
  assert.equal(imported.stdout, "", `${entry} must not run main when imported`);
});

test("resource guardian reaches its command handler through a linked install", t => {
  const dir = scratch(t), link = join(dir, "trantor");
  symlinkSync(root, link);
  const result = spawnSync(process.execPath, [join(link, "bin/resource-guardian.mjs"), "invalid-command"], {
    encoding: "utf8", timeout: 8000, cwd: dir,
    env: { PATH: process.env.PATH, HOME: dir, AGENT_BUS_DIR: join(dir, "bus") },
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /usage: resource-guardian\.mjs/);
});

test("standalone leak guard runs through real and linked paths without the shared helper", t => {
  const dir = scratch(t), checkout = join(dir, "checkout"), link = join(dir, "linked");
  for (const file of ["bin/leak-guard.mjs", "lib/scrub.mjs"]) {
    mkdirSync(join(checkout, file.split("/")[0]), { recursive: true });
    copyFileSync(join(root, file), join(checkout, file));
  }
  assert.equal(existsSync(join(checkout, "lib/is-main.mjs")), false);
  symlinkSync(checkout, link);
  const script = join(checkout, "bin/leak-guard.mjs"), linked = join(link, "bin/leak-guard.mjs");
  for (const args of [[script], [linked], ["--preserve-symlinks-main", linked]]) {
    const result = spawnSync(process.execPath, args, { cwd: dir, encoding: "utf8", timeout: 8000 });
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /usage: node bin\/leak-guard\.mjs/);
  }
  const imported = spawnSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(pathToFileURL(linked).href)})`], {
    cwd: dir, encoding: "utf8", timeout: 8000,
  });
  assert.equal(imported.status, 0, imported.stderr);
  assert.equal(imported.stdout + imported.stderr, "");
});
