import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CONFIG_SCHEMA, resolveConfigSetting, validateConfigValue } from "../../lib/config-schema.mjs";
import { CONFIG_PLACES } from "../../lib/config-places.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
mkdirSync(join(root, ".agent-bus-out"), { recursive: true });

function fixture(t) {
  const dir = mkdtempSync(join(root, ".agent-bus-out", "config-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bus = join(dir, "bus");
  mkdirSync(bus);
  const path = join(bus, "config.json");
  const run = (...args) => spawnSync(process.execPath, [join(root, "bin/cli.mjs"), "config", ...args], {
    env: { ...process.env, HOME: dir, AGENT_BUS_DIR: bus, RELAY_DATA_DIR: join(dir, "unused") },
    cwd: root, encoding: "utf8", timeout: 10000,
  });
  const json = (...args) => {
    const result = run("--json", "--", ...args);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  return { bus, path, run, json };
}

test("schema declares documented defaults and validators for the spec", () => {
  for (const row of CONFIG_SCHEMA) {
    assert.ok(row.doc && row.type && row.validator);
    if (row.default !== null && row.default !== "") assert.ok(row.validator.safeParse(row.default).success, row.key);
  }
  assert.equal(resolveConfigSetting("healthHeartbeat").default, true);
  assert.equal(resolveConfigSetting("updateDesktopNotify").default, false);
  assert.equal(resolveConfigSetting("resourceGuardian.treeBytes").default, 8 * 1024 ** 3);
  assert.equal(validateConfigValue("contextWindow", "auto"), 0);
});

test("every setting row carries a section and a label, and no place is left over", () => {
  for (const row of CONFIG_SCHEMA) assert.ok(row.section && row.label, `${row.key} needs a section and a label`);
  assert.deepEqual(Object.keys(CONFIG_PLACES).sort(), CONFIG_SCHEMA.map(row => row.key).sort());
});

test("validation rejects wrong types, bounds, malformed identities and unknown paths", () => {
  for (const [key, value] of [
    ["publishUsage", "false"], ["lowQuotaPct", 101], ["lowBalance.USD", -1],
    ["contextWarnFrac", 0], ["contextWarnFrac", 0.95], ["contextWindow", 1.2],
    ["seatMachine", "two words"], ["seatMachine", ""], ["projects.demo.seatMachine", "-x"], ["seatRetirement.idleHours", -1], ["paneRetireHours", Infinity], ["handoffPromptTimeout", 0],
    ["codeModeProjects", ["../escape"]], ["operatorNames", ["Alice\nBob"]],
    ["machineLabel", "My Machine"], ["resourceGuardian.keep", ["/usr/bin/worker"]],
    ["resourceGuardian.pressureMs", 29999], ["resourceGuardian.treeBytes", 0],
    ["projects.demo.commitAuthor.email", "invalid"], ["projects.demo.commitAuthor", { name: "Alice" }],
  ]) assert.throws(() => validateConfigValue(key, value), /Invalid value/, key);
  for (const key of ["unknown", "url", "projects.__proto__.commitAuthor.name", "projects.a.constructor.commitAuthor.name", "lowBalance.bad", "seatRetirement.keep../escape"])
    assert.throws(() => resolveConfigSetting(key), /Unknown config key/, key);
});

test("CLI set/get/unset round trips, preserves siblings and mode, leaves no temp file", t => {
  const f = fixture(t);
  writeFileSync(f.path, JSON.stringify({ url: "https://hub.example.test", resourceGuardian: { graceMs: 17000 } }));
  chmodSync(f.path, 0o600);
  assert.equal(f.json("get", "seatRetirement.idleHours").configured, false);
  const saved = f.json("set", "seatRetirement.idleHours", "0");
  assert.equal(saved.value, 0);
  assert.equal(saved.configured, true);
  assert.equal(f.json("get", saved.key).value, 0);
  assert.equal(f.json("unset", saved.key).value, 2);
  const stored = JSON.parse(readFileSync(f.path, "utf8"));
  assert.equal(stored.url, "https://hub.example.test");
  assert.equal(stored.resourceGuardian.graceMs, 17000);
  assert.equal(statSync(f.path).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(f.bus), ["config.json"]);
});

test("dynamic project IDs with dots remain one map key; author can be written atomically", t => {
  const f = fixture(t);
  const author = { name: "Alice Example", email: "alice@example.test" };
  f.json("set", "projects.my.project.commitAuthor", JSON.stringify(author));
  f.json("set", "seatRetirement.keep.my.project", '["codex-9"]');
  assert.equal(f.json("get", "projects.my.project.commitAuthor.email").value, author.email);
  const stored = JSON.parse(readFileSync(f.path, "utf8"));
  assert.deepEqual(stored.projects["my.project"].commitAuthor, author);
  assert.deepEqual(stored.seatRetirement.keep["my.project"], ["codex-9"]);
  assert.ok(f.json("list").settings.some(row => row.key === "projects.my.project.commitAuthor.email"));
});

test("lists, strings, booleans, custom currencies and auto context values round trip", t => {
  const f = fixture(t);
  assert.equal(f.json("set", "publishUsage", "false").value, false);
  assert.deepEqual(f.json("set", "codeModeProjects", '["demo"]').value, ["demo"]);
  assert.equal(f.json("set", "projects.demo.commitAuthor.name", "Alice Example").value, "Alice Example");
  assert.equal(f.json("set", "lowBalance.GBP", "2.5").value, 2.5);
  assert.equal(f.json("set", "contextWindow", "auto").value, 0);
  assert.equal(f.json("get", "lowBalance.USD").value, 5);
});

test("unknown keys and bad input fail without writing", t => {
  const f = fixture(t);
  for (const args of [["get", "unknown"], ["set", "unknown", "1"], ["unset", "unknown"],
    ["set", "publishUsage", "yes"], ["set", "lowQuotaPct", "101"], ["set", "operatorNames", "alice,bob"],
    ["list", "--bogus"], ["set", "publishUsage", "true", "extra"]]) {
    const result = f.run(...args, "--json");
    assert.notEqual(result.status, 0, JSON.stringify(args));
    assert.equal(result.stdout, "");
  }
  assert.deepEqual(readdirSync(f.bus), []);
});

test("invalid existing JSON or parent objects are never replaced", t => {
  const f = fixture(t);
  for (const raw of ["{broken", "[]", '{"seatRetirement":"wrong"}']) {
    writeFileSync(f.path, raw);
    const result = f.run("set", "seatRetirement.idleHours", "2");
    assert.notEqual(result.status, 0);
    assert.equal(readFileSync(f.path, "utf8"), raw);
  }
});

test("list exposes filenames and limit provenance without reading seat secrets", t => {
  const f = fixture(t);
  mkdirSync(join(f.bus, "seat-env"));
  writeFileSync(join(f.bus, "seat-env", "worker.env"), "PRIVATE_TOKEN=never-print-this\n");
  const result = f.json("list");
  assert.equal(result.path, f.path);
  assert.equal(result.seatEnvFiles[0].name, "worker.env");
  assert.ok(result.runnerLimits.some(row => row.name === "TRANTOR_TURN_MAX_MS"));
  assert.ok(result.schema.some(row => row.key === "seatRetirement.keep.<project>"));
  assert.doesNotMatch(JSON.stringify(result), /never-print-this/);
});

test("deny add/list defaults to masked output; reveal is explicit; remove uses stable ID", t => {
  const f = fixture(t);
  writeFileSync(join(f.bus, "leak-deny.txt"), "# keep this comment\n");
  const added = f.json("deny", "add", "private-example");
  assert.equal(added.count, 1);
  assert.equal(added.entries[0].masked, "p*** (15 chars)");
  assert.equal(added.entries[0].value, undefined);
  assert.doesNotMatch(JSON.stringify(added), /private-example/);
  assert.equal(f.json("deny", "add", "private-example").count, 1);
  const plain = f.run("deny", "list");
  assert.doesNotMatch(plain.stdout, /private-example/);
  assert.match(plain.stdout, /p\*\*\* \(15 chars\)/);
  assert.equal(f.json("deny", "list", "--reveal").entries[0].value, "private-example");
  f.json("deny", "add", "second-example");
  assert.equal(f.json("deny", "remove", added.entries[0].id).count, 1);
  assert.equal(f.json("deny", "list", "--reveal").entries[0].value, "second-example");
  assert.match(readFileSync(join(f.bus, "leak-deny.txt"), "utf8"), /# keep this comment/);
  assert.equal(statSync(join(f.bus, "leak-deny.txt")).mode & 0o777, 0o600);
  assert.notEqual(f.run("deny", "remove", added.entries[0].id).status, 0);
});

test("deny rejects multiline/comments/bad regex, supports regex and option-like literal entries", t => {
  const f = fixture(t);
  for (const bad of ["", "# comment", "one\ntwo", "/[/i"]) assert.notEqual(f.run("deny", "add", bad).status, 0);
  assert.equal(f.json("deny", "add", "/example\\.test/i").count, 1);
  assert.equal(f.json("deny", "add", "--help").count, 2);
  assert.equal(f.json("deny", "add", "--json").count, 3);
});

test("probes are a read-only normalized view and never execute commands", t => {
  const f = fixture(t);
  mkdirSync(join(f.bus, "handoff-probes"));
  const path = join(f.bus, "handoff-probes", "demo.json");
  const raw = JSON.stringify([{ name: "status", command: "exit 97" }, { name: "slow", command: "false", timeoutMs: 99999 }]);
  writeFileSync(path, raw);
  const result = f.json("probes", "demo");
  assert.equal(result.path, path);
  assert.equal(result.probes[0].timeoutMs, 5000);
  assert.equal(result.probes[1].timeoutMs, 20000);
  assert.equal(readFileSync(path, "utf8"), raw);
  assert.deepEqual(f.json("probes", "missing").probes, []);
  assert.notEqual(f.run("probes", "../escape").status, 0);
});
