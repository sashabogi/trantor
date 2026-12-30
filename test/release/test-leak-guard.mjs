// #15155: the leak guard refuses private details in tracked files. Every fixture below is
// synthetic and assembled from pieces, so this file passes the guard it tests.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { parse } from "yaml";
import { loadAllow, NO_LIST, parseDenyList, publicIpv4, scanText } from "../../bin/leak-guard.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const ip = (...octets) => octets.join(".");
const homeOf = (base, name) => `/${base}/${name}/notes.md`;
const realIp = ip(8, 8, 4, 4);
const tailnetHost = ["box", "tail1234", "ts", "net"].join(".");
const personalEmail = ["jo", ["mail", "dev"].join(".")].join("@");
const fakeKey = "sk" + "-" + "A1b2".repeat(6);
const denyWord = "zanzibarproject";
const allow = { homeNames: new Set(["alice"]), emails: new Set(), files: {}, granted: new Set() };
const rulesOf = (text, deny = []) => scanText("src/a.txt", text, allow, deny).map(f => f.rule);

test("only an address outside loopback, private, link-local and documentation ranges is public", () => {
  for (const safe of [[127, 0, 0, 1], [10, 1, 2, 3], [172, 16, 0, 1], [172, 31, 255, 1], [192, 168, 1, 1],
    [169, 254, 1, 1], [192, 0, 2, 7], [198, 51, 100, 7], [203, 0, 113, 7], [0, 0, 0, 0], [255, 255, 255, 255]]) {
    assert.equal(publicIpv4(safe.map(String)), false, ip(...safe));
  }
  for (const real of [[8, 8, 4, 4], [100, 99, 1, 2], [172, 32, 0, 1], [192, 0, 3, 1]]) {
    assert.equal(publicIpv4(real.map(String)), true, ip(...real));
  }
  assert.equal(publicIpv4(["300", "1", "1", "1"]), false, "an octet over 255 is not an address");
  assert.equal(publicIpv4(["1", "02", "3", "4"]), false, "a zero-padded group is a version, not an address");
});

test("each generic rule reports the file, the line and the rule", () => {
  const findings = scanText("src/a.txt", `ok\nhost = ${realIp}\n`, allow);
  assert.deepEqual(findings, [{ file: "src/a.txt", line: 2, rule: "ipv4", shown: realIp }]);
  assert.deepEqual(rulesOf(`see ${homeOf("Users", "morgan")}`), ["home-path"]);
  assert.deepEqual(rulesOf(`see ${homeOf("home", "morgan")}`), ["home-path"]);
  assert.deepEqual(rulesOf(`ssh ${tailnetHost}`), ["tailnet-host"]);
  assert.deepEqual(rulesOf(`mail ${personalEmail}`), ["email"]);
  assert.deepEqual(rulesOf(`key = "${fakeKey}"`), ["secret:openai-key"]);
  assert.deepEqual(scanText("docs/.DS_Store", "\0\0", allow).map(f => f.rule), ["ds-store"]);
});

test("synthetic values pass", () => {
  assert.deepEqual(rulesOf(`${ip(192, 0, 2, 10)} ${ip(127, 0, 0, 1)} version 1.2.3.4.5`), []);
  assert.deepEqual(rulesOf(homeOf("Users", "alice")), [], "an allowlisted synthetic home");
  assert.deepEqual(rulesOf("import x from \"../features/home/widget\""), [], "a source directory named home");
  assert.deepEqual(rulesOf("to: jo@example.com, sam@mail.example, icon@2x.png, pkg@1.2.3"), []);
});

test("a secret is never shown in full", () => {
  const [finding] = scanText("src/a.txt", `key = "${fakeKey}"`, allow);
  assert.ok(!finding.shown.includes(fakeKey.slice(0, 8)), finding.shown);
});

test("the per-file allowlist grants a rule or one exact value to one file only", () => {
  const scoped = { ...allow, files: { "test/t.mjs": ["secret", `ipv4=${realIp}`] } };
  assert.deepEqual(scanText("test/t.mjs", `${fakeKey} ${realIp}`, scoped), []);
  assert.deepEqual(scanText("test/t.mjs", ip(9, 9, 9, 9), scoped).map(f => f.rule), ["ipv4"], "another value in the same file");
  assert.deepEqual(scanText("src/other.mjs", `${fakeKey} ${realIp}`, scoped).map(f => f.rule).sort(), ["ipv4", "secret:openai-key"]);
});

test("the repository allowlist holds only names, addresses and per-file grants", () => {
  const loaded = loadAllow(root);
  assert.ok(loaded.homeNames.has("alice") && loaded.homeNames.size < 30);
  assert.ok(loaded.emails.size <= 5, "the global email allowlist stays short");
  for (const [file, entries] of Object.entries(loaded.files)) {
    assert.ok(statSync(join(root, file)).isFile(), `${file} exists`);
    for (const entry of entries) assert.match(entry, /^(secret(:[a-z0-9-]+)?|(ipv4|email|home-path|tailnet-host)=\S+)$/, `${file}: ${entry}`);
  }
});

test("the private deny-list takes words and regexes, and its matches are masked", () => {
  const deny = parseDenyList(`# names only this machine knows\n\n${denyWord}\n/acme-\\d+/i\n/(/\n`);
  assert.deepEqual(deny.map(d => [d.entry, Boolean(d.invalid)]), [[3, false], [4, false], [5, true]]);
  const findings = scanText("src/a.txt", `uses ${denyWord.toUpperCase()}\nand ACME-42\n`, allow, deny);
  assert.deepEqual(findings.map(f => [f.line, f.rule]), [[1, "private-deny"], [2, "private-deny"]]);
  assert.match(findings[0].shown, /^deny-list entry 3: /);
  assert.ok(!findings[0].shown.toLowerCase().includes(denyWord), findings[0].shown);
});

function cloneWithGuard(t) {
  const dir = mkdtempSync(join(tmpdir(), "leak-guard-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const rel of ["bin/leak-guard.mjs", "lib/scrub.mjs", "hooks/githooks/pre-commit"]) {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    cpSync(join(root, rel), join(dir, rel));
  }
  mkdirSync(join(dir, "configs"));
  writeFileSync(join(dir, "configs/leak-guard.json"), JSON.stringify({ homeNames: ["alice"], emails: [], files: {} }));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "module" }));
  const denyPath = join(dir, "..", `${dir.split("/").pop()}-deny.txt`);
  writeFileSync(denyPath, `${denyWord}\n`);
  t.after(() => rmSync(denyPath, { force: true }));
  const env = { ...process.env, TRANTOR_LEAK_DENY: denyPath, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
  const git = (...args) => spawnSync("git", ["-C", dir, "-c", "user.email=fixture@example.test", "-c", "user.name=fixture",
    "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", env });
  git("init", "-q");
  git("config", "core.hooksPath", "hooks/githooks");
  git("add", "-A");
  return { dir, git, env };
}

test("a commit carrying a home path, a real address and a deny-listed name is refused; cleaned, it lands", t => {
  const { dir, git, env } = cloneWithGuard(t);
  const first = git("commit", "-qm", "guard");
  assert.equal(first.status, 0, first.stderr);

  writeFileSync(join(dir, "notes.txt"), `fine\npath ${homeOf("Users", "morgan")}\nhub ${realIp}\nfor ${denyWord}\n`);
  git("add", "notes.txt");
  const refused = git("commit", "-qm", "leak");
  assert.notEqual(refused.status, 0, "the commit is refused");
  assert.match(refused.stderr, /notes\.txt:2: \[home-path\]/);
  assert.match(refused.stderr, /notes\.txt:3: \[ipv4\]/);
  assert.match(refused.stderr, /notes\.txt:4: \[private-deny\]/);
  assert.ok(!refused.stderr.includes(denyWord), "the deny-listed name is not echoed");
  assert.match(refused.stderr, /commit refused/);

  // The index is what gets committed: a clean working copy does not excuse a dirty staged file.
  writeFileSync(join(dir, "notes.txt"), "fine\n");
  assert.notEqual(spawnSync("node", ["bin/leak-guard.mjs", "--staged"], { cwd: dir, env }).status, 0);
  git("add", "notes.txt");
  const landed = git("commit", "-qm", "clean");
  assert.equal(landed.status, 0, landed.stderr);

  const all = spawnSync("node", ["bin/leak-guard.mjs", "--all"], { cwd: dir, env, encoding: "utf8" });
  assert.equal(all.status, 0, all.stderr);
  assert.match(all.stdout, /file\(s\) clean \(1 private deny-list entries\)/);
});

test("--all refuses a tracked .DS_Store and a leak already in the tree; no mode is a usage error", t => {
  const { dir, git, env } = cloneWithGuard(t);
  writeFileSync(join(dir, ".DS_Store"), Buffer.from([0, 1, 2]));
  writeFileSync(join(dir, "host.txt"), `ssh ${tailnetHost}\n`);
  git("add", "-A");
  assert.equal(git("commit", "-qm", "old leak", "--no-verify").status, 0);
  const all = spawnSync("node", ["bin/leak-guard.mjs", "--all"], { cwd: dir, env, encoding: "utf8" });
  assert.equal(all.status, 1);
  assert.match(all.stderr, /\.DS_Store:0: \[ds-store\]/);
  assert.match(all.stderr, /host\.txt:1: \[tailnet-host\]/);
  assert.equal(spawnSync("node", ["bin/leak-guard.mjs"], { cwd: dir, env }).status, 2);
});

test("without a private list the guard says that names went unchecked, also when it finds something", t => {
  const { dir, git, env } = cloneWithGuard(t);
  const all = denyFile => spawnSync("node", ["bin/leak-guard.mjs", "--all"], { cwd: dir, env: { ...env, TRANTOR_LEAK_DENY: denyFile }, encoding: "utf8" });
  const missing = join(dir, "no-such-list.txt");
  assert.equal(all(missing).status, 0);
  assert.ok(all(missing).stderr.includes(NO_LIST));
  assert.ok(!all(env.TRANTOR_LEAK_DENY).stderr.includes(NO_LIST));
  const onlyNotes = join(dir, "notes-only.txt");
  writeFileSync(onlyNotes, "# nothing listed yet\n");
  assert.ok(all(onlyNotes).stderr.includes(NO_LIST), "a list without entries checks nothing either");
  writeFileSync(join(dir, "host.txt"), `ssh ${tailnetHost}\n`);
  git("add", "host.txt");
  assert.equal(all(missing).status, 1);
  assert.ok(all(missing).stderr.includes(NO_LIST));
});

test("the guard is wired into the commit hook, CI and the suite runner", () => {
  assert.ok(statSync(join(root, "hooks/githooks/pre-commit")).mode & 0o111, "pre-commit is executable");
  assert.match(readFileSync(join(root, "hooks/githooks/pre-commit"), "utf8"), /node bin\/leak-guard\.mjs --staged/);
  const ci = parse(readFileSync(join(root, ".github/workflows/ci.yml"), "utf8")).jobs.ci.steps;
  assert.ok(ci.some(step => step.run === "node bin/leak-guard.mjs --all"), "ci.yml runs --all");
  const listed = spawnSync("node", ["test/run.mjs", "--list"], { cwd: root, encoding: "utf8" });
  assert.match(listed.stdout, /gate\s+release\/leak-guard\n/);
});
