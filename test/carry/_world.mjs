// #17754: two pretend machines, a pretend origin and a private carry remote, all in one temp folder.
import "../isolate-bus.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { restoreCarry, saveCarry, carryStatus } from "../../lib/carry.mjs";

export const PROJECT = "demo-app";
// Built at run time so the repo itself never holds a secret-looking string.
export const FAKE_SECRET = ["AKIA", "ABCDEFGHIJKLMNOP"].join("");

const SSH = `#!/bin/sh
real="$CARRY_TEST_HOSTNAME"
config=""
while [ $# -gt 0 ]; do
  case "$1" in
    -G) config=1; shift ;;
    -o|-p) shift 2 ;;
    --) shift; break ;;
    *) break ;;
  esac
done
host="$1"; shift
echo "$host $config $*" >> "$CARRY_TEST_SSH_LOG"
if [ -n "$config" ]; then if [ -z "$real" ]; then real="$host"; fi; echo "hostname $real"; exit 0; fi
exec sh -c "$*"
`;

export function world({ remote } = {}) {
  const root = realpathSync(mkdtempSync(join(process.env.TMPDIR, "carry-")));
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "ssh"), SSH);
  chmodSync(join(bin, "ssh"), 0o755);
  const setting = remote ?? join(root, "vault", "<project>.git");
  const machine = name => {
    const home = join(root, name), bus = join(home, ".agent-bus"), projects = join(home, "projects");
    mkdirSync(bus, { recursive: true }); mkdirSync(projects, { recursive: true });
    writeFileSync(join(bus, "config.json"), JSON.stringify({ machineLabel: name, carryRemote: setting }));
    writeFileSync(join(home, ".gitconfig"), "[user]\n\tname = fixture\n\temail = fixture@example.test\n[init]\n\tdefaultBranch = main\n[protocol \"file\"]\n\tallow = always\n[gc]\n\tauto = 0\n[maintenance]\n\tauto = false\n");
    const env = { ...process.env, HOME: home, AGENT_BUS_DIR: bus, TRANTOR_DEV_ROOT: projects, GIT_CONFIG_GLOBAL: join(home, ".gitconfig"), GIT_CONFIG_NOSYSTEM: "1",
      PATH: `${bin}:${process.env.PATH}`, CARRY_TEST_SSH_LOG: join(root, "ssh.log"), CARRY_TEST_HOSTNAME: "" };
    delete env.RELAY_DATA_DIR; delete env.RELAY_PROJECT;
    const dir = join(projects, PROJECT);
    const git = (...args) => execFileSync("git", args, { cwd: dir, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 20000 }).trim();
    const at = path => join(dir, path);
    const put = (path, data, mode) => { mkdirSync(dirname(at(path)), { recursive: true }); writeFileSync(at(path), data); if (mode) chmodSync(at(path), mode); };
    return { name, home, bus, dir, env, git, put, at, read: path => readFileSync(at(path), "utf8"), has: path => existsSync(at(path)),
      save: (options = {}) => saveCarry({ project: PROJECT, env, ...options }),
      restore: (options = {}) => restoreCarry({ project: PROJECT, env, quiet: true, ...options }),
      status: () => carryStatus({ project: PROJECT, env }),
      config: change => writeFileSync(join(bus, "config.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(bus, "config.json"), "utf8")), ...change })) };
  };
  const laptop = machine("laptop"), desk = machine("desk");
  const vault = join(root, "vault", `${PROJECT}.git`), origin = join(root, "origin.git");
  return { root, laptop, desk, vault, origin, machine };
}

/** A checkout on the laptop with one pushed commit. */
export function started(options) {
  const w = world(options);
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", w.origin], { env: w.laptop.env });
  mkdirSync(w.laptop.dir);
  w.laptop.git("init", "-q");
  w.laptop.put("README.txt", "hello\n");
  w.laptop.put("src/app.js", "let a = 1;\n");
  w.laptop.put(".gitignore", "ignored/\n*.log\n");
  w.laptop.git("add", "-A");
  w.laptop.git("commit", "-qm", "first");
  w.laptop.git("remote", "add", "origin", w.origin);
  w.laptop.git("push", "-q", "-u", "origin", "main");
  return w;
}
export function cloned(w, m = w.desk) {
  execFileSync("git", ["clone", "-q", w.origin, m.dir], { env: m.env, stdio: "ignore" });
  return w;
}

/** Staged, unstaged, untracked, deleted, executable, linked and oddly named work. */
export function messy(m) {
  m.git("checkout", "-qb", "feature/one");
  m.put("src/two.js", "two\n");
  m.git("add", "-A"); m.git("commit", "-qm", "second");
  m.put("staged.txt", "staged\n"); m.git("add", "staged.txt");
  m.put("staged.txt", "staged then edited\n");
  m.put("src/app.js", "let a = 2;\n");
  m.git("rm", "-q", "--cached", "src/two.js");
  m.put("run.sh", "#!/bin/sh\n", 0o755);
  m.put("a name with spaces.txt", "spaces\n");
  m.put("line\nbreak.txt", "newline\n");
  m.put("caf\u00e9/\u65e5\u672c.txt", "unicode\n");
  execFileSync("ln", ["-s", "/nowhere/secret-place", m.at("link")]);
  m.put("ignored/big.bin", "ignored\n");
}

/** Every byte the user could notice: files, index, refs, logs, config, hooks and stash. */
export function visible(m) {
  const out = {};
  const walk = path => {
    for (const name of readdirSync(join(m.dir, path)).sort()) {
      const rel = join(path, name), info = lstatSync(join(m.dir, rel));
      if (info.isDirectory()) { out[rel] = "dir"; walk(rel); }
      // Git refreshes the time on an object it finds again; its content and name stay the same.
      else out[rel] = [info.mode, rel.startsWith(".git/objects/") ? 0 : info.mtimeMs, info.isSymbolicLink() ? readlinkSync(join(m.dir, rel)) : readFileSync(join(m.dir, rel), "latin1")];
    }
  };
  walk("");
  return out;
}
export const plainStatus = m => m.git("--no-optional-locks", "status", "--porcelain=v2", "--branch", "--untracked-files=all");
export const refsOf = (dir, env) => execFileSync("git", ["-C", dir, "for-each-ref", "--format=%(refname) %(objectname)"], { env, encoding: "utf8" });
export const allContent = (dir, env) => {
  const list = spawnSync("git", ["-C", dir, "cat-file", "--batch-all-objects", "--batch"], { env, maxBuffer: 1 << 28 });
  return list.stdout.toString("latin1");
};
export const indexStamp = m => statSync(m.at(".git/index"), { bigint: true }).mtimeNs;

export const ok = (row, status) => { assert.equal(row.status, status, `${row.message} ${JSON.stringify(row.decisions ?? "")}`); return row; };
export const saved = async m => ok(await m.save(), "saved");
export const files = m => m.git("status", "--porcelain=v1", "-z", "--untracked-files=all");
export const untouched = async (m, act) => {
  const before = visible(m), status = plainStatus(m), log = m.git("reflog");
  const row = await act();
  const after = visible(m);
  // A new branch and its objects are the only additions allowed.
  for (const [path, value] of Object.entries(before)) if (value !== "dir" && !path.startsWith(".git/worktrees")) assert.deepEqual(after[path], value, path);
  assert.deepEqual(Object.keys(after).filter(path => !(path in before) && !/^\.git\/(?:objects|refs\/(?:heads|trantor)|logs\/refs\/(?:heads|trantor))(?:\/|$)/.test(path)), []);
  assert.equal(plainStatus(m), status); assert.equal(m.git("reflog"), log);
  return row;
};
