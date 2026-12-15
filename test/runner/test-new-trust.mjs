import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { drillEnv } from "../drill-env.mjs";
import { startTestHub } from "../lib/test-hub.mjs";
import { trustCreatedClaudeProject } from "../../lib/claude-project-trust.mjs";

const run = promisify(execFile);
const home = process.env.HOME;
const dev = join(home, "dev");
mkdirSync(dev);
const config = join(home, ".claude.json");
const hub = await startTestHub();
const env = drillEnv({ HOME: home, RELAY_URL: hub.base, TRANTOR_DEV_ROOT: dev,
  RELAY_PROJECT: "parent-project", RELAY_SESSION: "studio:parent-project", TRANTOR_ORCH: "parent-project",
  TRANTOR_NO_UPDATE_CHECK: "1", CLAUDE_CONFIG_DIR: "" });
const cli = resolve("bin/cli.mjs");
const create = (name, args = [], extra = {}) => run(process.execPath,
  [cli, "new", name, "--permissions", "ask", "--json", ...args], { env: { ...env, ...extra }, timeout: 20000 });
let checks = 0;
function check(name, fn) { fn(); checks++; console.log(`ok ${checks} - ${name}`); }
try {
  const prior = '{\n  "counter": 1e3, "escaped": "\\u0061", "projects": {"/unrelated": {"hasTrustDialogAccepted": false, "mcpServers": {"x": {"args": ["a", {"nested": true}]}}}}\n}\n';
  writeFileSync(config, prior);
  const brief = join(home, "brief.md");
  writeFileSync(brief, "# Brief\nMake a timer.\n");
  const result = await create("fresh-project", ["--brief", brief]);
  const fresh = JSON.parse(result.stdout).dir;
  const text = readFileSync(config, "utf8");
  check("new from another session trusts only its newly created checkout", () => {
    const parsed = JSON.parse(text);
    assert.deepEqual(parsed.projects[realpathSync(fresh)], { hasTrustDialogAccepted: true });
    assert.deepEqual(Object.keys(parsed.projects), ["/unrelated", realpathSync(fresh)]);
    assert.equal(parsed.projects["/unrelated"].hasTrustDialogAccepted, false);
  });
  check("every byte outside the inserted project entry survives", () => {
    assert.equal(text.replace(',' + JSON.stringify(realpathSync(fresh)) + ':{"hasTrustDialogAccepted":true}', ''), prior);
  });
  const kickoff = await run(process.execPath, [cli, "genesis-kickoff", "fresh-project"], {
    cwd: fresh, env: drillEnv({ HOME: home, RELAY_URL: hub.base }), timeout: 20000,
  });
  check("new trusted brief still selects the PRD review kickoff", () => assert.match(kickoff.stdout, /run \/trantor:prd-review/));

  for (const [name, flags] of [["existing-empty", []], ["adopted", ["--adopt"]]]) {
    mkdirSync(join(dev, name));
    if (flags.length) writeFileSync(join(dev, name, "README.md"), "Existing work\n");
    await create(name, flags);
    check(`${name} never gains trust`, () => assert.equal(readFileSync(config, "utf8"), text));
  }
  await assert.rejects(create("fresh-project"));
  check("refused new never changes trust", () => assert.equal(readFileSync(config, "utf8"), text));

  const custom = join(home, "custom-claude");
  const target = join(dev, "with-entry");
  mkdirSync(custom);
  const original = `{ "projects": {${JSON.stringify(target)}: { "hasTrustDialogAccepted": false, "keep": [1e2, "\\u0062"] }}, "keep": true }`;
  writeFileSync(join(custom, ".claude.json"), original);
  await create("with-entry", [], { CLAUDE_CONFIG_DIR: custom });
  check("custom config updates only the existing trust value", () => {
    assert.equal(readFileSync(join(custom, ".claude.json"), "utf8"), original.replace('"hasTrustDialogAccepted": false', '"hasTrustDialogAccepted": true'));
    assert.equal(readFileSync(config, "utf8"), text);
  });

  const alias = join(home, "alias");
  symlinkSync(dev, alias);
  await create("canonical", ["--dir", alias]);
  check("symlinked development root trusts only the real checkout path", () => {
    const projects = JSON.parse(readFileSync(config, "utf8")).projects;
    assert.deepEqual(projects[join(dev, "canonical")], { hasTrustDialogAccepted: true });
    assert.equal(projects[join(alias, "canonical")], undefined);
    assert.equal(projects[dev], undefined);
  });

  for (const malformed of ['{broken', '[]', '{"projects": null}', '{"projects":{}, "projects":{}}']) {
    writeFileSync(join(custom, ".claude.json"), malformed);
    check("invalid config is preserved and refused", () => {
      assert.throws(() => trustCreatedClaudeProject(fresh, { HOME: home, CLAUDE_CONFIG_DIR: custom }));
      assert.equal(readFileSync(join(custom, ".claude.json"), "utf8"), malformed);
    });
  }
  const warning = await create("trust-warning", [], { CLAUDE_CONFIG_DIR: custom });
  check("trust failure gives an actionable warning without clobbering config", () => {
    assert.match(warning.stderr, /could not record Claude folder trust.*Terminal face/);
    assert.equal(readFileSync(join(custom, ".claude.json"), "utf8"), '{"projects":{}, "projects":{}}');
  });
  const missing = join(home, "empty-config");
  await create("first-trust", [], { CLAUDE_CONFIG_DIR: missing });
  check("missing Claude config is created with only project trust", () => {
    assert.deepEqual(JSON.parse(readFileSync(join(missing, ".claude.json"), "utf8")), {
      projects: { [join(dev, "first-trust")]: { hasTrustDialogAccepted: true } },
    });
  });
} finally { await hub.stop(); }
console.log(`${checks} checks passed`);
