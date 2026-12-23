// #17754: only a private place may receive snapshots, and only through plain arguments.
import { PROJECT, cloned, refsOf, started } from "./_world.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseRemote, privateAddress } from "../../lib/carry/remote.mjs";
import { nameReason, safeBranch, safePath } from "../../lib/carry/policy.mjs";
import { validateConfigValue } from "../../lib/config-schema.mjs";

const CLI = fileURLToPath(new URL("../../bin/cli.mjs", import.meta.url));

test("only plain ssh and local addresses are accepted", () => {
  assert.equal(parseRemote("vault:/srv/carry/<project>.git", "demo").url, "ssh://vault/srv/carry/demo.git");
  assert.equal(parseRemote("ssh://me@vault:2222/srv/<project>.git", "demo").url, "ssh://me@vault:2222/srv/demo.git");
  assert.equal(parseRemote("/mnt/carry/<project>.git", "demo").host, "");
  for (const bad of ["", "https://example.test/<project>.git", "git://vault/a.git", "ext::sh -c id", "file:///srv/a.git", "-oProxyCommand=id:/a.git", "ssh://-oProxyCommand=id/a.git",
    "vault:relative.git", "vault:/srv/../a.git", "vault:/srv/$(id).git", "vault:/srv/a b.git", "vault:/srv/a'.git", "vault:/srv/a", "/srv/.git"]) {
    assert.throws(() => parseRemote(bad, "demo"), /carryRemote must look like/, bad);
    if (bad) assert.throws(() => validateConfigValue("carryRemote", bad));
  }
  assert.throws(() => validateConfigValue("carryRemote", "vault:/srv/shared.git"));
  assert.equal(validateConfigValue(`projects.${PROJECT}.carryRemote`, "vault:/srv/one.git"), "vault:/srv/one.git");
});

test("addresses, file names and branch names are judged correctly", () => {
  for (const address of ["10.0.0.4", "192.168.1.2", "127.0.0.1", "::1", "fd00::1", "fe80::1", "::ffff:10.0.0.4"]) assert.ok(privateAddress(address), address);
  assert.ok(privateAddress([100, 101, 1, 2].join("."))); assert.ok(!privateAddress([100, 128, 1, 2].join(".")));
  for (const address of [[8, 8, 8, 8].join("."), "2606:4700::1", `::ffff:${[8, 8, 8, 8].join(".")}`]) assert.ok(!privateAddress(address), address);
  for (const path of [".env", "a/.env.local", ".envrc", "id_rsa", "id_ed25519_work", "x.PEM", ".ssh/config"]) assert.ok(nameReason(path), path);
  for (const path of ["environment.ts", "id_rsa.pub", "keys.ts", "src/env.js"]) assert.equal(nameReason(path), "", path);
  for (const path of ["a/b", ".github/x", ".gitignore", "a..b", ".gitmodules"]) assert.ok(safePath(path), path);
  for (const path of ["/a", "a//b", "..", ".git", "a/.Git/b", ".git /x", ".git./x", "GIT~1/x", "a\\.git\\x"]) assert.ok(!safePath(path), path);
  for (const name of ["main", "seat/one", "a/-x", "feature/\u65e5"]) assert.ok(safeBranch(name), name);
  for (const name of ["-x", "a..b", "a b", "a.lock", ".a", "HEAD", "a@{1}", "a\nb"]) assert.ok(!safeBranch(name), name);
});

test("a public host is refused, also behind an ssh alias or a public name", async () => {
  const w = started({ remote: "vault:/srv/<project>.git" }), m = w.laptop;
  for (const [host, addresses] of [["github.com", []], ["ssh.github.com", []], [[8, 8, 8, 8].join("."), []], ["box.example.com", [{ address: [8, 8, 8, 8].join(".") }]]]) {
    m.env.CARRY_TEST_HOSTNAME = host;
    const row = await m.save({ resolveName: async () => addresses });
    assert.equal(row.status, "error"); assert.match(row.message, /is public/, host);
  }
  assert.ok(!readFileSync(join(w.root, "ssh.log"), "utf8").includes("git"), "nothing was sent");
});

test("the repository is created over ssh with one quoted path, then used from both machines", async () => {
  const w = started(); 
  for (const m of [w.laptop, w.desk]) m.config({ carryRemote: `vault:${w.root}/deep/er/<project>.git` });
  w.laptop.put("x.txt", "x\n");
  const row = await w.laptop.save();
  assert.equal(row.status, "saved", row.message);
  const path = join(w.root, "deep/er", `${PROJECT}.git`), log = readFileSync(join(w.root, "ssh.log"), "utf8");
  assert.ok(existsSync(join(path, "HEAD"))); assert.ok(log.includes(`git init --bare --quiet --object-format=sha1 '${path}'`));
  assert.equal((await cloned(w).desk.restore()).status, "restored"); assert.equal(w.desk.read("x.txt"), "x\n");
});

test("one of the project's own remotes is refused", async () => {
  const w = started(), m = w.laptop, before = refsOf(w.origin, m.env);
  m.config({ carryRemote: "", projects: { [PROJECT]: { carryRemote: w.origin } } });
  assert.match((await m.save()).message, /own remotes/);
  m.config({ projects: { [PROJECT]: { carryRemote: "vault:/srv/one.git" } } });
  m.git("remote", "add", "backup", "someone@vault:/srv/one");
  assert.match((await m.save()).message, /own remotes/);
  m.config({ projects: {}, carryRemote: "vault:/srv/one.git" });
  assert.match((await m.save()).message, /must contain <project>/);
  assert.equal(refsOf(w.origin, m.env), before);
});

test("the command line saves, restores and reports in plain text and JSON", () => {
  const w = started(), run = (m, ...args) => spawnSync(process.execPath, [CLI, "carry", ...args], { cwd: m.home, env: m.env, encoding: "utf8", timeout: 60000 });
  w.laptop.put("odd\u001b[31m.txt", "x\n"); w.laptop.put(".env", "A=1\n");
  const save = run(w.laptop, "save", PROJECT);
  assert.equal(save.status, 0, save.stderr); assert.match(save.stdout, /saved main with 0 commits not pushed and 1 changed file/); assert.match(save.stdout, /not carried: \.env, environment files stay/);
  const all = JSON.parse(run(w.laptop, "save", "--all", "--json").stdout);
  assert.deepEqual(all.projects.map(row => [row.project, row.status]), [[PROJECT, "unchanged"]]);
  assert.match(run(w.laptop, "status").stdout, /ready to restore/);
  cloned(w); w.desk.put("mine.txt", "mine\n");
  const restore = run(w.desk, "restore", PROJECT, "--quiet");
  assert.equal(restore.status, 3, restore.stdout); assert.match(restore.stdout, /needs you: both machines changed or staged work/);
  for (const bad of [[], ["wipe"], ["save", "a", "b"], ["save", "--nope"], ["restore", "--all"]]) assert.equal(run(w.laptop, ...bad).status, 2, bad.join(" "));
});
