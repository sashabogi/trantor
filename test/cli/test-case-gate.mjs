import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { caseGate } from "../../lib/case-gate.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const OUT = join(ROOT, ".agent-bus-out");
mkdirSync(OUT, { recursive: true });

function fixture(t) {
  const dir = mkdtempSync(join(OUT, "case-gate-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const init = spawnSync("git", ["init", "-q"], { cwd: dir, encoding: "utf8" });
  assert.equal(init.status, 0, init.stderr);
  const repo = {
    dir,
    write(file, text = "fixture\n") {
      const path = join(dir, file);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
    },
    add(...files) {
      const result = spawnSync("git", ["add", "--", ...files], { cwd: dir, encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
    },
    index(file, text = "fixture\n") {
      const blob = spawnSync("git", ["hash-object", "-w", "--stdin"], { cwd: dir, input: text, encoding: "utf8" });
      assert.equal(blob.status, 0, blob.stderr);
      const result = spawnSync("git", ["update-index", "--add", "--cacheinfo", `100644,${blob.stdout.trim()},${file}`], { cwd: dir, encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
    },
    commit(message) {
      const result = spawnSync("git", ["-c", "user.email=fixture@example.test", "-c", "user.name=fixture", "-c", "commit.gpgsign=false", "commit", "-qm", message], { cwd: dir, encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
    },
  };
  repo.write("README.md");
  repo.add("README.md");
  repo.commit("initial");
  return repo;
}

test("two indexed paths differing only in case name both paths and suggest a rename", t => {
  const repo = fixture(t);
  repo.index("desktop/src/ReviewTabs.txt");
  repo.index("desktop/src/reviewTabs.txt");
  assert.equal(existsSync(join(repo.dir, "desktop/src/ReviewTabs.txt")), false);
  assert.equal(existsSync(join(repo.dir, "desktop/src/reviewTabs.txt")), false);
  const issues = caseGate({ cwd: repo.dir });
  assert.equal(issues.length, 1);
  assert.match(issues[0], /desktop\/src\/ReviewTabs\.txt/);
  assert.match(issues[0], /desktop\/src\/reviewTabs\.txt/);
  assert.match(issues[0], /differ only in letter case/);
  assert.match(issues[0], /rename one path with git mv/);
});

test("a newly indexed path is compared with committed paths without using the disk", t => {
  const repo = fixture(t);
  repo.write("src/existing.txt");
  repo.add("src/existing.txt");
  repo.commit("tracked file");
  repo.index("src/Existing.txt");
  const issues = caseGate({ cwd: repo.dir });
  assert.equal(issues.length, 1);
  assert.match(issues[0], /src\/existing\.txt/);
  assert.match(issues[0], /src\/Existing\.txt/);
});

test("relative imports must match the tracked file's exact letter case", t => {
  const repo = fixture(t);
  repo.write("src/ReviewTabs.ts", "export const review = 1;\n");
  repo.write("src/consumer.ts", 'import { review } from "./reviewTabs";\nexport { review };\n');
  repo.add("src/ReviewTabs.ts", "src/consumer.ts");
  const issues = caseGate({ cwd: repo.dir });
  assert.equal(issues.length, 1);
  assert.match(issues[0], /src\/consumer\.ts imports "\.\/reviewTabs"/);
  assert.match(issues[0], /only src\/ReviewTabs\.ts matches/);
  assert.match(issues[0], /correct the import's letter case or rename the imported file/);
});

test("exact imports, TypeScript's .js specifiers, and extensionless directory imports pass", t => {
  const repo = fixture(t);
  repo.write("src/ReviewTabs.ts", "export const review = 1;\n");
  repo.write("src/model/index.ts", "export const model = 1;\n");
  repo.write("src/consumer.ts", 'import { review } from "./ReviewTabs.js";\nimport { model } from "./model";\nexport { review, model };\n');
  repo.add("src/ReviewTabs.ts", "src/model/index.ts", "src/consumer.ts");
  assert.deepEqual(caseGate({ cwd: repo.dir }), []);
});

test("two modules whose names differ in case and ending fail where an import without an ending could mean either", t => {
  const repo = fixture(t);
  repo.write("src/agentTalk.ts", "export const items = 1;\n");
  repo.write("src/AgentTalk.tsx", "export const Talk = 1;\n");
  repo.write("src/view/Chat.tsx", 'import { Talk } from "../AgentTalk";\nexport { Talk };\n');
  repo.add("src");
  // The importer itself did not change: a new file beside an old one is enough.
  const issues = caseGate({ cwd: repo.dir, importFiles: ["src/agentTalk.ts"] });
  assert.equal(issues.length, 1);
  assert.match(issues[0], /src\/view\/Chat\.tsx imports "\.\.\/AgentTalk"/);
  assert.match(issues[0], /src\/AgentTalk\.tsx or src\/agentTalk\.ts/);
  assert.match(issues[0], /rename one of them with git mv/);
});

test("names that differ in case and ending pass when every import names its ending or means a stylesheet", t => {
  const repo = fixture(t);
  repo.write("src/Panel.tsx", "export const Panel = 1;\n");
  repo.write("src/panel.css", "a {}\n");
  repo.write("src/Gate.mjs", "export const gate = 1;\n");
  repo.write("src/gate.js", "export const other = 1;\n");
  repo.write("src/consumer.ts", 'import { Panel } from "./Panel";\nimport "./panel.css";\nimport { gate } from "./Gate.mjs";\nimport { other } from "./gate.js";\nexport { Panel, gate, other };\n');
  repo.add("src");
  assert.deepEqual(caseGate({ cwd: repo.dir }), []);
});

test("slop-gate enforces collisions before its no-lintable-files early exit", t => {
  const repo = fixture(t);
  repo.index("src/Name.txt");
  repo.index("src/name.txt");
  const run = spawnSync(process.execPath, [join(ROOT, "bin/slop-gate.mjs")], { cwd: repo.dir, encoding: "utf8" });
  const output = `${run.stdout}${run.stderr}`;
  assert.equal(run.status, 1, output);
  assert.match(output, /src\/Name\.txt and src\/name\.txt/);
  assert.match(output, /slop-gate: 1 case-sensitivity error/);
  assert.doesNotMatch(output, /ambiguous argument 'HEAD'/);
});

test("a clean case result does not turn the no-lintable exit into a combined verdict", t => {
  const repo = fixture(t);
  const run = spawnSync(process.execPath, [join(ROOT, "bin/slop-gate.mjs")], { cwd: repo.dir, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /case-gate: clean \(tracked and new paths, changed relative imports\)\./);
  assert.match(run.stdout, /slop-gate: no lintable changes — pass\./);
  assert.doesNotMatch(run.stdout, /pass \(case-gate clean\)/);
});

test("the integration runner invokes the same repository-wide gate", () => {
  const runner = readFileSync(join(ROOT, "test/run.mjs"), "utf8");
  assert.match(runner, /import \{ caseGate \} from "\.\.\/lib\/case-gate\.mjs"/);
  assert.match(runner, /caseGate\(\{ cwd: ROOT \}\)/);
  assert.match(runner, /case-gate FAILED/);
});
