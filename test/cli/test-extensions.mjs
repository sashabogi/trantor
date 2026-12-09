import assert from "node:assert/strict";
import { test } from "node:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync, realpathSync, readdirSync, lstatSync } from "node:fs";
import { join, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { readExtensions, formatExtensions } from "../../lib/extensions.mjs";
import { parseAction, runAction } from "../../lib/extensions/actions.mjs";
import { checkHealth } from "../../lib/extensions/health.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const FIXTURE = fileURLToPath(new URL("../fixtures/extensions", import.meta.url));
const OUT = join(ROOT, ".agent-bus-out");
mkdirSync(OUT, { recursive: true });
const SECRET = "PLANTED_SECRET";

function fixture(t) {
  const dir = mkdtempSync(join(OUT, "extensions-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(FIXTURE, dir, { recursive: true, verbatimSymlinks: true });
  const home = join(dir, "home");
  const project = join(dir, "project");
  const source = join(home, ".claude.json");
  writeFileSync(source, readFileSync(source, "utf8").replaceAll("@PROJECT@", project));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  return { dir, home, project, bin };
}

function cli(f, args = [], cwd = f.dir) {
  return spawnSync(process.execPath, [join(ROOT, "bin", "cli.mjs"), "extensions", ...args], {
    encoding: "utf8", cwd, timeout: 10_000,
    env: { HOME: f.home, PATH: f.bin, TRANTOR_NO_UPDATE_CHECK: "1" },
  });
}

function executable(path, code) {
  writeFileSync(path, `#!${process.execPath}\n${code}\n`);
  chmodSync(path, 0o755);
}

test("inventory uses contract schema, absolute sources, stable IDs and all four real config shapes", t => {
  const f = fixture(t);
  const inventory = readExtensions(f.home, f.project, { machine: "fixture", readAt: 123 });
  assert.equal(inventory.schema, 1);
  assert.equal(inventory.machine, "fixture");
  assert.equal(inventory.readAt, 123);
  assert.equal(inventory.project, f.project);
  assert.deepEqual(inventory.harnesses.map(row => [row.id, row.installed, row.version]), [
    ["claude", true, null], ["codex", true, null], ["kimi", true, null], ["opencode", true, null],
  ]);
  assert.equal(inventory.mcp.length, 21);
  assert.equal(inventory.skills.length, 12);
  assert.equal(inventory.plugins.length, 6);
  assert.equal(inventory.marketplaces.length, 2);
  assert.deepEqual(inventory.errors, []);
  for (const row of inventory.mcp) {
    assert.equal(row.id, `${row.harness}:mcp:${row.scope}:${row.plugin ? `${row.plugin}/` : ""}${row.name}`);
    assert.ok(isAbsolute(row.source));
    assert.equal(row.health, "unknown");
  }
  for (const row of inventory.skills) assert.ok(isAbsolute(row.path));
  for (const row of inventory.plugins) assert.ok(isAbsolute(row.installPath));
});

test("whole CLI inventory has unique stable IDs when plugins share MCP and skill names", t => {
  const f = fixture(t);
  const result = cli(f, ["--json", "--project", f.project]);
  assert.equal(result.status, 0, result.stderr);
  const inventory = JSON.parse(result.stdout);
  const ids = Object.values(inventory).filter(Array.isArray).flat().filter(row => row.id).map(row => row.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const [collection, kind, name] of [["mcp", "mcp", "slack"], ["skills", "skill", "shared-skill"]]) {
    const rows = inventory[collection].filter(row => row.name === name);
    assert.deepEqual(rows.map(row => row.id).sort(), [
      `claude:${kind}:plugin:default@official/${name}`,
      `claude:${kind}:plugin:enabled@official/${name}`,
    ]);
    assert.notEqual(rows[0].source || rows[0].path, rows[1].source || rows[1].path);
  }
  const reread = readExtensions(f.home, f.project);
  for (const collection of ["mcp", "skills", "plugins"]) {
    assert.deepEqual(reread[collection].map(row => row.id), inventory[collection].map(row => row.id));
  }
});

test("(a) no env/environment/headers/oauth/query secret reaches actual JSON or table output", t => {
  const f = fixture(t);
  for (const args of [["--json"], []]) {
    const result = cli(f, [...args, "--project", f.project]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    assert.ok(!result.stdout.includes(SECRET));
    assert.match(result.stdout, /mobbin/);
    assert.match(result.stdout, /opencode-remote/);
  }
  const inventory = JSON.parse(cli(f, ["--json", "--project", f.project]).stdout);
  const mobbin = inventory.mcp.find(row => row.name === "mobbin");
  assert.equal(mobbin.url, "https://api.mobbin.com/mcp");
  assert.deepEqual(mobbin.envKeys, ["Authorization", "clientSecret"]);
  const hostinger = inventory.mcp.find(row => row.name === "hostinger-mcp");
  assert.deepEqual(hostinger.args, ["--yes", "hostinger-mcp", "--token", "--api-key", "--port", "8000"]);
  assert.deepEqual(hostinger.envKeys, ["API_TOKEN"]);
  assert.deepEqual(inventory.mcp.find(row => row.name === "opencode-local").envKeys, ["SERVICE_KEY"]);
  assert.equal(inventory.marketplaces.find(row => row.name === "remote").source, "https://market.example/catalog");
});

test("(b) corrupt JSON produces one safe error while other harnesses print with exit zero", t => {
  const f = fixture(t);
  const source = join(f.home, ".kimi", "mcp.json");
  writeFileSync(source, `{"env": "${SECRET}", broken`);
  const result = cli(f, ["--json"]);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(!result.stdout.includes(SECRET));
  const inventory = JSON.parse(result.stdout);
  assert.deepEqual(inventory.errors, [{ source, message: "JSON parse error" }]);
  assert.ok(inventory.mcp.some(row => row.harness === "codex"));
  assert.ok(inventory.mcp.some(row => row.harness === "opencode"));
  const table = cli(f);
  assert.equal(table.status, 0);
  assert.ok(!table.stdout.includes(SECRET));
  assert.match(table.stdout, /JSON parse error/);
});

test("corrupt TOML does not leak parser excerpts or hide the other harnesses", t => {
  const f = fixture(t);
  const source = join(f.home, ".codex", "config.toml");
  writeFileSync(source, `token = "${SECRET}"\nbroken = [`);
  const result = cli(f, ["--json"]);
  assert.equal(result.status, 0);
  assert.ok(!result.stdout.includes(SECRET));
  const inventory = JSON.parse(result.stdout);
  assert.deepEqual(inventory.errors, [{ source, message: "TOML parse error" }]);
  assert.ok(inventory.mcp.some(row => row.harness === "kimi"));
});

test("(c) absent harnesses are installed:false with no entries or errors", t => {
  const f = fixture(t);
  rmSync(f.home, { recursive: true });
  mkdirSync(f.home);
  const result = cli(f, ["--json"]);
  assert.equal(result.status, 0);
  const inventory = JSON.parse(result.stdout);
  assert.equal(inventory.project, null);
  assert.ok(inventory.harnesses.every(row => !row.installed));
  for (const name of ["mcp", "skills", "plugins", "marketplaces", "errors"]) assert.deepEqual(inventory[name], []);
});

test("(d) plugin settings disable its MCPs and skills; absent settings enable the plugin", t => {
  const f = fixture(t);
  const inventory = readExtensions(f.home, f.project);
  const disabled = inventory.plugins.find(row => row.name === "disabled");
  assert.equal(disabled.id, "claude:plugin:disabled@official");
  assert.equal(disabled.enabled, false);
  assert.deepEqual(disabled.provides, { skills: 1, commands: 1, agents: 1, hooks: true, mcp: 2 });
  assert.equal(disabled.installedAt, "2025-12-25T20:22:38.807Z");
  assert.equal(disabled.version, "1.0.0");
  assert.ok(inventory.mcp.filter(row => row.plugin === "disabled@official").every(row => !row.enabled));
  assert.equal(inventory.skills.find(row => row.plugin === "disabled@official").enabled, false);
  assert.equal(inventory.plugins.find(row => row.name === "enabled").enabled, true);
  assert.equal(inventory.plugins.find(row => row.name === "default").enabled, true);
  assert.equal(inventory.mcp.find(row => row.name === "default-server").enabled, true);
  assert.equal(inventory.plugins.find(row => row.name === "other-project"), undefined);
});

test("(e) a symlinked skill directory is followed and linkedFrom identifies its absolute target", t => {
  const f = fixture(t);
  const inventory = readExtensions(f.home, null);
  const linked = inventory.skills.find(row => row.name === "linked");
  assert.equal(linked.linkedFrom, realpathSync(join(f.dir, "shared", "linked-skill")));
  assert.equal(linked.path, join(f.home, ".claude", "skills", "linked", "SKILL.md"));
  assert.equal(linked.description, "A skill shared through a symlink.");
  const grilling = inventory.skills.find(row => row.name === "grilling");
  assert.equal(grilling.linkedFrom, null);
  assert.equal(grilling.description, "Grill the user relentlessly about a plan. Check assumptions before implementation.");
});

test("project selection adds local MCPs and project MCPs/skills, never unrelated projects", t => {
  const f = fixture(t);
  const user = readExtensions(f.home);
  assert.ok(user.mcp.every(row => !["project", "local"].includes(row.scope)));
  assert.ok(user.skills.every(row => row.scope !== "project"));
  const project = readExtensions(f.home, f.project);
  assert.equal(project.mcp.find(row => row.name === "checkout-local").scope, "local");
  assert.equal(project.mcp.find(row => row.name === "project-server").scope, "project");
  assert.equal(project.skills.find(row => row.name === "project-skill").scope, "project");
  assert.ok(!JSON.stringify(project).includes("do-not-list"));
});

test("Codex uses real TOML and opencode command arrays and enabled:false are preserved", t => {
  const f = fixture(t);
  const inventory = readExtensions(f.home);
  const codex = inventory.mcp.find(row => row.name === "quoted.server");
  assert.equal(codex.command, "codex-mcp");
  assert.deepEqual(codex.args, ["serve", "--api_key"]);
  assert.deepEqual(codex.envKeys, ["API_KEY"]);
  assert.equal(inventory.mcp.find(row => row.name === "remote").enabled, false);
  const local = inventory.mcp.find(row => row.name === "opencode-local");
  assert.equal(local.transport, "stdio");
  assert.equal(local.command, "npx");
  assert.deepEqual(local.args, ["--yes", "opencode-mcp", "--access-token"]);
  assert.equal(inventory.mcp.find(row => row.name === "opencode-remote").transport, "http");
  assert.equal(inventory.mcp.find(row => row.name === "opencode-remote").enabled, false);
});

test("health is opt-in; native CLI output maps to safe versions and health statuses", t => {
  const f = fixture(t);
  const calls = join(f.dir, "calls");
  const lines = ["mobbin: https://api.mobbin.com/mcp - ✓ Connected", "rea: https://rea.example/mcp - ✗ Failed to connect", "hostinger-mcp: npx - ⚠ Needs authentication", "plugin:enabled:inline-server: inline-mcp - ✓ Connected"];
  for (const name of ["claude", "codex", "kimi", "opencode"]) {
    executable(join(f.bin, name), `import fs from 'node:fs'; fs.appendFileSync(${JSON.stringify(calls)}, ${JSON.stringify(name)} + ' ' + process.argv.slice(2).join(' ') + '\\n'); console.log(process.argv[2] === '--version' ? 'v2.1.301 ${SECRET}' : ${JSON.stringify(lines.join("\n") + "\n" + SECRET)});`);
  }
  const plain = JSON.parse(cli(f, ["--json"]).stdout);
  assert.ok(plain.mcp.every(row => row.health === "unknown"));
  assert.ok(plain.harnesses.every(row => row.version === null));
  assert.throws(() => readFileSync(calls), { code: "ENOENT" });
  const probe = spawnSync(join(f.bin, "claude"), ["--version"], { encoding: "utf8" });
  assert.equal(probe.status, 0, probe.stderr);
  rmSync(calls);
  const result = cli(f, ["--json", "--health"]);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(!result.stdout.includes(SECRET));
  const health = JSON.parse(result.stdout);
  assert.ok(health.harnesses.every(row => row.version === "2.1.301"));
  assert.equal(health.mcp.find(row => row.name === "mobbin").health, "ok");
  assert.equal(health.mcp.find(row => row.name === "rea").health, "failed");
  assert.equal(health.mcp.find(row => row.name === "hostinger-mcp").health, "needs-auth");
  assert.equal(health.mcp.find(row => row.name === "inline-server").health, "ok");
  assert.equal(health.mcp.find(row => row.name === "disabled-server").health, "unknown");
  assert.equal(readFileSync(calls, "utf8").trim().split("\n").length, 5);
});

test("native probes have a 20-second kill cap and failed probes remain unknown", t => {
  const f = fixture(t);
  const inventory = readExtensions(f.home);
  const calls = [];
  checkHealth(inventory, { claude: "/fixture/claude" }, (command, args, options) => {
    calls.push([command, args]);
    assert.equal(options.timeout, 20_000);
    assert.equal(options.killSignal, "SIGKILL");
    return { status: null, signal: "SIGKILL", error: new Error(SECRET), stdout: SECRET };
  });
  assert.equal(calls.length, 2);
  assert.ok(inventory.mcp.every(row => row.health === "unknown"));
  assert.ok(!JSON.stringify(inventory).includes(SECRET));
});

test("a CLI on PATH marks a harness installed without invoking it during a normal read", t => {
  const f = fixture(t);
  rmSync(f.home, { recursive: true });
  mkdirSync(f.home);
  executable(join(f.bin, "codex"), "process.exit(99);");
  const result = cli(f, ["--json"]);
  assert.equal(result.status, 0);
  const inventory = JSON.parse(result.stdout);
  assert.equal(inventory.harnesses.find(row => row.id === "codex").installed, true);
  assert.equal(inventory.harnesses.find(row => row.id === "claude").installed, false);
});

test("default project comes from git root and --project takes precedence", t => {
  const f = fixture(t);
  executable(join(f.bin, "git"), `console.log(${JSON.stringify(f.project)});`);
  const result = cli(f, ["--json"]);
  assert.equal(result.status, 0);
  assert.equal(JSON.parse(result.stdout).project, f.project);
  const explicit = cli(f, ["--json", "--project", f.dir]);
  assert.equal(JSON.parse(explicit.stdout).project, f.dir);
});

test("bad plugin metadata does not prevent its MCP file, skills or other plugins from appearing", t => {
  const f = fixture(t);
  const source = join(f.home, ".claude/plugins/cache/official/disabled/1/.claude-plugin/plugin.json");
  writeFileSync(source, SECRET);
  const inventory = readExtensions(f.home, f.project);
  assert.deepEqual(inventory.errors, [{ source, message: "JSON parse error" }]);
  assert.ok(inventory.mcp.some(row => row.name === "disabled-server"));
  assert.ok(inventory.skills.some(row => row.name === "plugin-skill"));
  assert.equal(inventory.plugins.length, 6);
  assert.ok(!formatExtensions(inventory).includes(SECRET));
});

test("malformed skill YAML is safe; descriptions stop at 300 characters", t => {
  const f = fixture(t);
  const source = join(f.home, ".claude/skills/grilling/SKILL.md");
  writeFileSync(source, `---\ndescription: [${SECRET}\n---\n`);
  let inventory = readExtensions(f.home);
  assert.deepEqual(inventory.errors, [{ source, message: "YAML parse error" }]);
  assert.equal(inventory.skills.find(row => row.name === "grilling").description, null);
  assert.ok(!JSON.stringify(inventory).includes(SECRET));
  writeFileSync(source, `---\ndescription: ${"a".repeat(400)}\n---\n`);
  inventory = readExtensions(f.home);
  assert.equal(inventory.skills.find(row => row.name === "grilling").description.length, 300);
});

function snapshot(directory) {
  return readdirSync(directory).sort().flatMap(name => {
    const path = join(directory, name);
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) return [[path, "link", stat.mtimeMs]];
    if (stat.isDirectory()) return snapshot(path);
    return [[path, readFileSync(path, "utf8"), stat.mtimeMs]];
  });
}

test("inventory and table rendering leave the supplied files untouched", t => {
  const f = fixture(t);
  const before = snapshot(f.dir);
  formatExtensions(readExtensions(f.home, f.project));
  cli(f, ["--json", "--project", f.project]);
  assert.deepEqual(snapshot(f.dir), before);
});

test("CLI help advertises the command and missing --project values are rejected", t => {
  const f = fixture(t);
  const result = spawnSync(process.execPath, [join(ROOT, "bin/cli.mjs"), "--help"], { encoding: "utf8", env: { HOME: f.home, PATH: f.bin } });
  assert.match(result.stdout, /trantor extensions.*--health/);
  assert.equal(cli(f, ["--project"]).status, 1);
  assert.match(cli(f, ["--help"]).stdout, /--project <dir>/);
});

test("synced plugins use manifest names, versions and metadata marketplaces across buckets", t => {
  const f = fixture(t);
  const result = cli(f, ["--json"]);
  assert.equal(result.status, 0, result.stderr);
  const inventory = JSON.parse(result.stdout);
  const synced = inventory.plugins.filter(row => row.scope === "synced");
  assert.deepEqual(synced.map(row => row.name), ["legal", "design", "marketing"]);
  assert.deepEqual(synced.map(row => row.version), ["3.1.0", "2.0.0", "4.2.0"]);
  for (const row of synced) {
    assert.equal(row.marketplace, "knowledge-work-plugins");
    assert.equal(row.id, `claude:plugin:${row.name}@knowledge-work-plugins`);
    assert.equal(row.installedAt, null);
    assert.equal(row.lastUpdated, null);
  }
  assert.equal(synced[0].description, "Account-synced legal plugin");
  assert.equal(synced[0].installPath, join(f.home, ".claude/plugins/synced/account-a/6f873d7e-0c29-4d35-bfee-e04ae68e0131"));
  assert.equal(synced[2].installPath, join(f.home, ".claude/plugins/synced/account-b/marketing~g2"));
  assert.equal(synced[0].enabled, true);
  assert.equal(synced[2].enabled, true);
  assert.deepEqual(inventory.errors, []);
  const table = cli(f);
  assert.equal(table.status, 0);
  assert.match(table.stdout, /Plugin\s+claude\s+synced\s+yes\s+legal@knowledge-work-plugins/);
  assert.ok(!result.stdout.includes(SECRET));
  assert.ok(!table.stdout.includes(SECRET));
});

test("synced plugin provides counts and child rows reuse plugin enabled state and secret handling", t => {
  const f = fixture(t);
  const inventory = readExtensions(f.home);
  const legal = inventory.plugins.find(row => row.name === "legal");
  assert.deepEqual(legal.provides, { skills: 1, commands: 1, agents: 1, hooks: false, mcp: 2 });
  const legalMcp = inventory.mcp.filter(row => row.plugin === "legal@knowledge-work-plugins");
  assert.equal(legalMcp.length, 2);
  assert.ok(legalMcp.every(row => row.scope === "plugin" && row.enabled));
  assert.equal(legalMcp.find(row => row.name === "legal-remote").url, "https://legal.example/mcp");
  assert.equal(inventory.skills.find(row => row.name === "contract-review").plugin, "legal@knowledge-work-plugins");
  const design = inventory.plugins.find(row => row.name === "design");
  assert.equal(design.enabled, false);
  assert.deepEqual(design.provides, { skills: 1, commands: 0, agents: 0, hooks: false, mcp: 1 });
  const designMcp = inventory.mcp.find(row => row.plugin === "design@knowledge-work-plugins");
  assert.equal(designMcp.enabled, false);
  assert.deepEqual(designMcp.args, ["--token"]);
  const designSkill = inventory.skills.find(row => row.plugin === "design@knowledge-work-plugins");
  assert.equal(designSkill.enabled, false);
  assert.equal(designSkill.scope, "plugin");
});

test("synced standalone skills span buckets and directories without SKILL.md are ignored", t => {
  const f = fixture(t);
  const inventory = readExtensions(f.home);
  const synced = inventory.skills.filter(row => row.scope === "synced");
  assert.deepEqual(synced.map(row => row.name), ["brief-writing", "research"]);
  for (const row of synced) {
    assert.equal(row.id, `claude:skill:synced:${row.name}`);
    assert.equal(row.plugin, null);
    assert.equal(row.enabled, true);
    assert.ok(isAbsolute(row.path));
  }
  assert.equal(synced[0].path, join(f.home, ".claude/skills/synced/account-a/brief-writing/SKILL.md"));
  assert.equal(synced[0].description, "Write a brief using an account-synced skill.");
  assert.ok(inventory.skills.every(row => !["synced", "account-a", "account-b", "no-skill"].includes(row.name)));
  assert.ok(inventory.plugins.every(row => !["incomplete", ".marketplaces.json", ".last-complete-round"].includes(row.name)));
  assert.deepEqual(inventory.errors, []);
});

test("a corrupt synced manifest yields one safe error and does not hide other synced entries", t => {
  const f = fixture(t);
  const source = join(f.home, ".claude/plugins/synced/account-b/marketing~g2/.claude-plugin/plugin.json");
  writeFileSync(source, SECRET);
  const result = cli(f, ["--json"]);
  assert.equal(result.status, 0);
  const inventory = JSON.parse(result.stdout);
  assert.deepEqual(inventory.errors, [{ source, message: "JSON parse error" }]);
  assert.deepEqual(inventory.plugins.filter(row => row.scope === "synced").map(row => row.name), ["legal", "design"]);
  assert.equal(inventory.skills.filter(row => row.scope === "synced").length, 2);
  assert.ok(!result.stdout.includes(SECRET));
});

function actionStub(f) {
  const calls = join(f.dir, "action-calls.jsonl");
  executable(join(f.bin, "claude"), `
    import fs from 'node:fs';
    import path from 'node:path';
    const args = process.argv.slice(2);
    fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ args, cwd: process.cwd() }) + '\\n');
    const home = process.env.HOME;
    const read = file => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
    const write = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value)); };
    if (args[0] === 'plugin') {
      const name = args[2];
      if (args[1] === 'install') {
        const file = path.join(home, '.claude/plugins/installed_plugins.json');
        const config = read(file);
        config.plugins[name] = [{ scope: 'user', installPath: path.join(home, '.claude/plugins/cache/new'), version: '1.0' }];
        write(file, config);
      } else {
        const file = path.join(home, '.claude/settings.json');
        const config = read(file);
        config.enabledPlugins[name] = args[1] === 'enable';
        write(file, config);
      }
    } else {
      const scope = args[args.indexOf('--scope') + 1];
      const file = scope === 'project' ? path.join(process.cwd(), '.mcp.json') : path.join(home, '.claude.json');
      const config = read(file);
      const container = scope === 'local' ? (config.projects ??= {})[process.cwd()] ??= {} : config;
      const servers = container.mcpServers ??= {};
      if (args[1] === 'remove') delete servers[args[4]];
      else {
        const transport = args[5];
        const name = args[6];
        servers[name] = transport === 'stdio' ? { command: args[8], args: args.slice(9) } : { type: transport, url: args[7] };
      }
      write(file, config);
    }
    console.log('native output must not pollute JSON');
  `);
  return () => readFileSync(calls, "utf8").trim().split("\n").map(line => JSON.parse(line));
}

test("plugin actions delegate argv and print the re-read row; install requires a known marketplace", t => {
  const f = fixture(t);
  const calls = actionStub(f);
  for (const operation of ["enable", "disable"]) {
    const result = cli(f, ["plugin", operation, "disabled@official", "--json", "--project", f.project]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).enabled, operation === "enable");
    assert.deepEqual(calls().at(-1), { args: ["plugin", operation, "disabled@official", "--scope", "user"], cwd: f.project });
  }
  const install = cli(f, ["plugin", "install", "new@official", "--json"]);
  assert.equal(install.status, 0, install.stderr);
  assert.equal(JSON.parse(install.stdout).name, "new");
  assert.deepEqual(calls().at(-1).args, ["plugin", "install", "new@official", "--scope", "user", "--json"]);
  assert.equal(cli(f, ["plugin", "install", "new@unknown", "--json"]).status, 1);
  assert.equal(calls().length, 3);
});

test("actions target the selected plugin or user MCP when plugin child names collide", t => {
  const f = fixture(t);
  const calls = actionStub(f);
  const before = readExtensions(f.home);
  const disabled = cli(f, ["plugin", "disable", "enabled@official", "--json"]);
  assert.equal(disabled.status, 0, disabled.stderr);
  assert.equal(JSON.parse(disabled.stdout).id, "claude:plugin:enabled@official");
  assert.deepEqual(calls().at(-1).args, ["plugin", "disable", "enabled@official", "--scope", "user"]);
  const after = readExtensions(f.home);
  for (const collection of ["mcp", "skills"]) {
    for (const row of before[collection].filter(row => row.plugin === "enabled@official" || row.plugin === "default@official")) {
      assert.deepEqual(after[collection].find(updated => updated.id === row.id), {
        ...row, enabled: row.plugin !== "enabled@official",
      });
    }
  }
  const options = ["--harness", "claude", "--scope", "user", "--json"];
  const added = cli(f, ["mcp", "add", "slack", ...options, "--url", "https://user.example/slack"]);
  assert.equal(added.status, 0, added.stderr);
  assert.equal(JSON.parse(added.stdout).id, "claude:mcp:user:slack");
  const removed = cli(f, ["mcp", "remove", "slack", ...options]);
  assert.equal(removed.status, 0, removed.stderr);
  assert.equal(JSON.parse(removed.stdout).id, "claude:mcp:user:slack");
  assert.deepEqual(readExtensions(f.home).mcp, after.mcp);
  const rejected = cli(f, ["mcp", "remove", "slack", "--harness", "claude", "--scope", "plugin", "--json"]);
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /--scope user\|project\|local/);
  assert.equal(calls().length, 3);
  assert.deepEqual(readExtensions(f.home).mcp, after.mcp);
});

test("MCP add/remove delegates each scope, stdio argv and remote transports without shell evaluation", t => {
  const f = fixture(t);
  const calls = actionStub(f);
  for (const scope of ["user", "project", "local"]) {
    const options = ["--harness", "claude", "--scope", scope, "--project", f.project, "--json"];
    const command = ["/path with spaces/server", "--json", "--project", "literal", "$(touch nope); x"];
    const added = cli(f, ["mcp", "add", "drill", ...options, "--", ...command]);
    assert.equal(added.status, 0, added.stderr);
    assert.equal(JSON.parse(added.stdout).scope, scope);
    assert.deepEqual(JSON.parse(added.stdout).args, command.slice(1));
    assert.deepEqual(calls().at(-1), { args: ["mcp", "add", "--scope", scope, "--transport", "stdio", "drill", "--", ...command], cwd: f.project });
    const removed = cli(f, ["mcp", "remove", "drill", ...options]);
    assert.equal(removed.status, 0, removed.stderr);
    assert.equal(JSON.parse(removed.stdout).removed, true);
    assert.deepEqual(calls().at(-1).args, ["mcp", "remove", "--scope", scope, "drill"]);
  }
  for (const transport of ["http", "sse"]) {
    const result = cli(f, ["mcp", "add", transport, "--harness", "claude", "--scope", "user", "--url", `https://example.test/mcp?token=${SECRET}`, "--transport", transport, "--json"]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).transport, transport);
    assert.ok(!result.stdout.includes(SECRET));
    assert.deepEqual(calls().at(-1).args, ["mcp", "add", "--scope", "user", "--transport", transport, transport, `https://example.test/mcp?token=${SECRET}`]);
  }
});

test("invalid actions and non-Claude harnesses never invoke a CLI or modify config", t => {
  const f = fixture(t);
  actionStub(f);
  const before = snapshot(f.home);
  for (const args of [
    ["plugin", "enable", "--all"], ["plugin", "install", "unqualified"],
    ["mcp", "remove", "mobbin", "--harness", "claude"],
    ["mcp", "add", "x", "--harness", "claude", "--scope", "user"],
    ["mcp", "add", "x", "--harness", "claude", "--scope", "user", "--url", "file:///tmp/x"],
    ["mcp", "add", "x", "--harness", "claude", "--scope", "user", "--url", "https://x.test", "--", "server"],
    ["mcp", "remove", "x", "--harness", "claude", "--scope", "plugin"],
    ["mcp", "remove", "x", "--harness", "claude", "--scope", "local"],
  ]) assert.equal(cli(f, args).status, 1, args.join(" "));
  for (const [harness, file] of [["codex", ".codex/config.toml"], ["kimi", ".kimi/mcp.json"], ["opencode", ".config/opencode/opencode.json"]]) {
    const result = cli(f, ["mcp", "remove", "x", "--harness", harness, "--scope", "user"]);
    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes(join(f.home, file)));
  }
  assert.deepEqual(snapshot(f.home), before);
  assert.throws(() => readFileSync(join(f.dir, "action-calls.jsonl")), { code: "ENOENT" });
});

test("native failure, missing binary and a successful no-op are reported as failed actions", t => {
  const f = fixture(t);
  const args = ["plugin", "enable", "disabled@official", "--json"];
  assert.equal(cli(f, args).status, 1);
  executable(join(f.bin, "claude"), `console.error('${SECRET}'); process.exit(7);`);
  const failed = cli(f, args);
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /exit 7/);
  assert.equal(failed.stdout, "");
  assert.ok(!failed.stderr.includes(SECRET));
  executable(join(f.bin, "claude"), "process.exit(0);");
  assert.match(cli(f, args).stderr, /does not yet show/);
});


test("command-source install asks the operator to review the native prompt, without accepting it", t => {
  const f = fixture(t);
  executable(join(f.bin, "claude"), `console.log(JSON.stringify({ shownCommand: { sha256: 'abc', command: '${SECRET}' } })); process.exit(1);`);
  const result = cli(f, ["plugin", "install", "new@official", "--json"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /requires confirmation/);
  assert.match(result.stderr, /claude plugin install new@official/);
  assert.ok(!result.stderr.includes(SECRET));
  assert.equal(result.stdout, "");
});


test("action timeout has a bounded kill and never claims a row was updated", t => {
  const f = fixture(t);
  const action = parseAction(["plugin", "enable", "disabled@official"]);
  assert.throws(() => runAction(action, { home: f.home, project: f.project, cliPaths: { claude: "/stub/claude" },
    run: (_command, _args, options) => {
      assert.equal(options.timeout, 120_000);
      assert.equal(options.killSignal, "SIGKILL");
      return { status: null, signal: "SIGKILL", error: { code: "ETIMEDOUT" } };
    },
  }), /timed out/);
});

test("MCP login delegates the native name without scope and rechecks only that row", t => {
  const f = fixture(t);
  for (const name of ["mobbin", "plugin:enabled:slack"]) {
    const calls = [];
    const action = parseAction(["mcp", "login", name, "--harness", "claude", "--json"]);
    const result = runAction(action, { home: f.home, project: null, cliPaths: { claude: "/stub/claude" },
      run: (_bin, argv) => {
        calls.push(argv);
        return { status: 0, stdout: argv[1] === "list" ? `${name}: https://example.test - Connected` : "Signed in" };
      },
    });
    assert.deepEqual(calls, [["mcp", "login", name], ["mcp", "list"]]);
    assert.equal(result.health, "ok");
    assert.equal(result.name, name.split(":").at(-1));
  }
});

test("MCP login rejects invalid options and propagates failed sign-in without checking health", t => {
  const f = fixture(t);
  assert.throws(() => parseAction(["mcp", "login", "mobbin"]), /requires --harness/);
  assert.throws(() => parseAction(["mcp", "login", "mobbin", "--harness", "claude", "--scope", "user"]), /only/);
  const calls = [];
  assert.throws(() => runAction(parseAction(["mcp", "login", "mobbin", "--harness", "claude"]), {
    home: f.home, project: null, cliPaths: { claude: "/stub/claude" },
    run: (_bin, argv) => { calls.push(argv); return { status: 7 }; },
  }), /exit 7/);
  assert.deepEqual(calls, [["mcp", "login", "mobbin"]]);
});
