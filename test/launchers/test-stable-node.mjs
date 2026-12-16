// #14646: launchd launchers must resolve node at EXEC time, never a versioned Homebrew Cellar
// path — `brew upgrade node` deletes the old Cellar directory, launchd restarts the job into
// exit 126, and the duty seat went silently dark for three days before anyone noticed. This
// suite pins the generated script/plist contents and the doctor's pinned-path extraction.
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import {
  NODE_FALLBACKS, nodeResolverSnippet, stableNodeExec,
  plistProgramArguments, commandPinnedPaths, plistPinnedPaths, scriptPinnedPaths,
} from "../../lib/launch-node.mjs";
import { keepalivePlist, wakeNudgeLauncherBody } from "../../bin/wake-nudge.mjs";
import { launchdPlist, diskLauncherBody } from "../../lib/disk.mjs";
import { restoreScriptBody } from "../../bin/herdr-agent.mjs";

const ROOT = new URL("../..", import.meta.url).pathname;
const out = join(ROOT, ".agent-bus-out", "launchers");
mkdirSync(out, { recursive: true });
const dir = mkdtempSync(join(out, "sn-"));

const bash = (script, env = {}) => spawnSync("/bin/bash", ["-c", script], { encoding: "utf8", env: { ...process.env, ...env } });

// ── the resolver itself ───────────────────────────────────────────────────────────────────────
test("the resolver searches the written PATH at exec time and never a Cellar path", () => {
  const snippet = nodeResolverSnippet();
  assert.match(snippet, /command -v node/);
  for (const fallback of NODE_FALLBACKS) assert.ok(snippet.includes(fallback), fallback);
  // no `&&` or `<` so a plist <string> can embed it as legal XML without escaping
  assert.doesNotMatch(snippet, /&&/);
  assert.doesNotMatch(snippet, /</);
  // a Cellar path resolved via PATH is refused, not exec'd
  assert.match(snippet, /\/Cellar\//);
});

test("stableNodeExec quotes the script and args, and its body has no pinned node", () => {
  const body = stableNodeExec("/x/bin/disk.mjs", ["--daily", "a b"]);
  assert.match(body, /exec "\$NODE_BIN" '\/x\/bin\/disk\.mjs' '--daily' 'a b'/);
  assert.doesNotMatch(body, /exec ("\$\(|\/opt|\/usr|\/bin\/node)/);
  const extracted = commandPinnedPaths(body.split("\n").at(-1));
  assert.deepEqual(extracted, ["/x/bin/disk.mjs"]);
});

test("the resolution actually runs: node found on PATH execs the script with its args", () => {
  const shimDir = join(dir, "shim"); mkdirSync(shimDir);
  const ran = join(dir, "ran.log");
  writeFileSync(join(shimDir, "node"), `#!/bin/sh\necho "node-shim $*" >> ${JSON.stringify(ran)}\n`, { mode: 0o755 });
  const script = join(dir, "script.mjs"); writeFileSync(script, "");
  const body = stableNodeExec(script, ["--daily", "a b"]);
  const r = bash(body, { PATH: `${shimDir}:/usr/bin:/bin` });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readFileSync(ran, "utf8"), `node-shim ${script} --daily a b\n`);
});

test("a node resolved THROUGH a Cellar directory is refused, not exec'd", () => {
  const fakeCellar = join(dir, "fakebrew", "Cellar", "node", "26.7.0", "bin"); mkdirSync(fakeCellar, { recursive: true });
  const ran = join(dir, "ran-cellar.log");
  writeFileSync(join(fakeCellar, "node"), `#!/bin/sh\necho "cellar-node $*" >> ${JSON.stringify(ran)}\n`, { mode: 0o755 });
  // PATH finds ONLY the Cellar node: the resolver must refuse it — NODE_BIN ends up empty or a
  // stable fallback, and the versioned binary is never the one that runs.
  const probe = `${nodeResolverSnippet()}\necho "$NODE_BIN"`;
  const r = bash(probe, { PATH: fakeCellar });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /Cellar/, "the resolved node must never be the versioned path");
  assert.ok(!existsSync(ran), "a Cellar node must never be exec'd");
});

test("an explicit override wins over the PATH resolution", () => {
  const shimDir = join(dir, "shim2"); mkdirSync(shimDir);
  const ran = join(dir, "ran-override.log");
  writeFileSync(join(shimDir, "node"), `#!/bin/sh\necho "override-shim $*" >> ${JSON.stringify(ran)}\n`, { mode: 0o755 });
  const script = join(dir, "script.mjs");
  const body = nodeResolverSnippet({ override: "TRANTOR_NODE_BIN" }) + `\necho "$NODE_BIN"\n`;
  const r = bash(body, { PATH: "/usr/bin:/bin", TRANTOR_NODE_BIN: join(shimDir, "node") });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), join(shimDir, "node"));
  assert.ok(!existsSync(ran));
});

// ── the generated artifacts ───────────────────────────────────────────────────────────────────
// #15497: the resolver body moved from the plist's `bash -c` into the named launcher script.
test("wake-nudge launcher resolves node at exec time; the plist carries the PATH it searches", () => {
  const body = wakeNudgeLauncherBody({ hub: "http://127.0.0.1:4477", script: "/repo/bin/wake-nudge.mjs" });
  assert.match(body, /command -v node/);
  assert.match(body, /exec "\$NODE_BIN" '\/repo\/bin\/wake-nudge\.mjs' 'run' '--hub' 'http:\/\/127\.0\.0\.1:4477'/);
  assert.doesNotMatch(body, /\/Cellar\/node/);
  assert.deepEqual(scriptPinnedPaths(body), ["/repo/bin/wake-nudge.mjs"]);
  const plist = keepalivePlist({ bus: "/Users/x/.agent-bus", home: "/Users/x", path: "/opt/homebrew/bin:/usr/bin:/bin" });
  assert.deepEqual(plistProgramArguments(plist), ["/Users/x/.agent-bus/launchers/trantor-wake-nudge"]);
  assert.match(plist, /<key>PATH<\/key><string>\/opt\/homebrew\/bin:\/usr\/bin:\/bin<\/string>/);
});

test("disk janitor launcher resolves node at exec time; the plist carries the PATH it searches", () => {
  const body = diskLauncherBody("/repo/bin/disk.mjs");
  assert.match(body, /command -v node/);
  assert.match(body, /'--daily'/);
  assert.doesNotMatch(body, /\/Cellar\/node/);
  assert.deepEqual(scriptPinnedPaths(body), ["/repo/bin/disk.mjs"]);
  const plist = launchdPlist({ bus: "/Users/x/.agent-bus", logPath: "/Users/x/.agent-bus/disk-launchd.log", path: "/opt/homebrew/bin:/usr/bin:/bin" });
  assert.deepEqual(plistProgramArguments(plist), ["/Users/x/.agent-bus/launchers/trantor-disk"]);
  assert.match(plist, /<key>StartCalendarInterval<\/key>\s*<dict>\s*<key>Minute<\/key>\s*<integer>0<\/integer>\s*<\/dict>/,
    "the disk janitor runs at the start of every hour");
  assert.match(plist, /<key>PATH<\/key><string>\/opt\/homebrew\/bin:\/usr\/bin:\/bin<\/string>/);
});

test("herdr restore script resolves node at exec time and still honours TRANTOR_NODE_BIN", () => {
  const script = restoreScriptBody({ herdr: "/opt/herdr", cli: "/srv/example/trantor/bin/cli.mjs", log: "/tmp/r.log" });
  assert.match(script, /NODE_BIN="\$\{TRANTOR_NODE_BIN:-\$\(command -v node 2>\/dev\/null\)\}"/);
  assert.match(script, /PATH="\/opt\/homebrew\/bin:\/usr\/local\/bin:\/usr\/bin:\/bin:\/usr\/sbin:\/sbin\$\{PATH:\+:\$PATH\}"/);
  assert.match(script, /"\$NODE_BIN" "\$TRANTOR_CLI" restore >> "\$RESTORE_LOG" 2>&1/);
  // the only "/Cellar/" text allowed is the resolver's refusal guard — never a pinned node path
  assert.doesNotMatch(script, /Cellar\/node/);
  // the pinned programs are herdr and the CLI — the node is NOT among them
  const pinned = scriptPinnedPaths(script);
  assert.ok(pinned.includes("/opt/herdr"));
  assert.ok(pinned.includes("/srv/example/trantor/bin/cli.mjs"));
  assert.ok(!pinned.some(p => /node$/.test(p)), JSON.stringify(pinned));
});

test("herdr restore script actually restores with a node resolved from PATH", () => {
  const root = join(dir, "herdr-run"); mkdirSync(join(root, "markers"), { recursive: true });
  const ran = join(root, "restore-calls.log");
  const fakeCli = join(root, "cli.mjs");
  writeFileSync(fakeCli, `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(ran)}, 'called\\n');\n`);
  const generated = join(root, "restore.sh");
  // no `node:` argument: the script must find node itself, through PATH
  writeFileSync(generated, restoreScriptBody({ herdr: join(root, "herdr"), cli: fakeCli, log: join(root, "restore.log") }));
  chmodSync(generated, 0o755);
  writeFileSync(join(root, "herdr"), `#!/bin/sh\necho 'status: running'\n`, { mode: 0o755 });
  const env = { PATH: process.env.PATH, TRANTOR_RESTORE_MARKER_DIR: join(root, "markers"), TRANTOR_RESTORE_BOOT_KEY: "123", TRANTOR_RESTORE_WAIT_SECONDS: "2", TRANTOR_RESTORE_SLEEP_SECONDS: "0" };
  const r = spawnSync("/bin/bash", [generated], { encoding: "utf8", env: { ...process.env, ...env } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readFileSync(ran, "utf8"), "called\n");
});

test("the hub plist template resolves node at exec time, in step with the lib", () => {
  const tpl = readFileSync(join(ROOT, "deploy", "com.trantor.hub.plist"), "utf8");
  const args = plistProgramArguments(tpl);
  assert.equal(args[0], "/bin/bash");
  assert.equal(args[1], "-c");
  // the template body is EXACTLY the lib's resolver + exec, so the two cannot drift
  assert.equal(args[2], stableNodeExec("__REPO__/hub.mjs", []));
  assert.match(tpl, /<key>PATH<\/key><string>\/opt\/homebrew\/bin:\/usr\/local\/bin:\/usr\/bin:\/bin<\/string>/);
  assert.ok(!tpl.includes("__NODE__"));
  assert.doesNotMatch(tpl, /\/Cellar\/node/);
  const setup = readFileSync(join(ROOT, "deploy", "setup.sh"), "utf8");
  assert.ok(!setup.includes("__NODE__"), "setup.sh must not bake a node path into the plist");
});

test("pick_node refuses a Homebrew Cellar node instead of baking it in", () => {
  const fakeCellar = join(dir, "pickbrew", "Cellar", "node", "26.7.0", "bin"); mkdirSync(fakeCellar, { recursive: true });
  writeFileSync(join(fakeCellar, "node"), "#!/bin/sh\n", { mode: 0o755 });
  const r = bash(`. ${JSON.stringify(join(ROOT, "deploy", "node-path.sh"))}; pick_node`, { PATH: `${fakeCellar}:/usr/bin:/bin`, TRANTOR_NODE_CANDIDATES: "/nonexistent/node" });
  assert.equal(r.stdout.trim(), "");
  assert.match(r.stderr, /Cellar/);
});

// ── the doctor-side extraction ────────────────────────────────────────────────────────────────
test("commandPinnedPaths: exec'd programs and quoted paths; command substitutions are not pinned", () => {
  assert.deepEqual(commandPinnedPaths("exec '/opt/herdr' server"), ["/opt/herdr"]);
  assert.deepEqual(commandPinnedPaths(`exec "/opt/homebrew/Cellar/node/26.7.0/bin/node" "/r/crew-runner.mjs" claude "/d"`),
    ["/opt/homebrew/Cellar/node/26.7.0/bin/node", "/r/crew-runner.mjs", "/d"]);
  assert.deepEqual(commandPinnedPaths("sleep 60; exec /opt/homebrew/bin/trantor seats up --login"), ["/opt/homebrew/bin/trantor"]);
  // the resolver body pins only its script — $() fallbacks and guarded candidates are not pinned
  const body = stableNodeExec("/x/s.mjs", ["run"]);
  assert.deepEqual(commandPinnedPaths(body.split("\n").at(-1)), ["/x/s.mjs"]);
  // non-path quoted strings are not paths
  assert.deepEqual(commandPinnedPaths("grep -q 'status: running' && exit 0"), []);
  assert.deepEqual(commandPinnedPaths("echo 'http://127.0.0.1:4477'"), []);
});

test("plistPinnedPaths: an old Cellar-pinning plist is fully extracted, a new one is not", () => {
  const old = `<plist version="1.0"><dict><key>Label</key><string>com.trantor.wake-nudge</string>
<key>ProgramArguments</key><array><string>/opt/homebrew/Cellar/node/26.13.1_2/bin/node</string><string>/repo/bin/wake-nudge.mjs</string><string>run</string><string>--hub</string><string>http://127.0.0.1:4477</string></array></dict></plist>`;
  assert.deepEqual(plistPinnedPaths(old), ["/opt/homebrew/Cellar/node/26.13.1_2/bin/node", "/repo/bin/wake-nudge.mjs"]);
  // #15497: a modern plist pins only its named launcher; the launcher's own programs are checked
  // by scriptPinnedPaths
  const modern = keepalivePlist({ bus: "/b", home: dir, path: "/bin" });
  assert.deepEqual(plistPinnedPaths(modern), ["/b/launchers/trantor-wake-nudge"]);
});

test("scriptPinnedPaths: the old duty launcher's pinned node is caught, the new one pins only its program", () => {
  const old = [
    "#!/bin/bash",
    "export RUNNER_RULES='run node /repo/bin/patrol.mjs and /repo/bin/other.mjs'",
    `exec "/opt/homebrew/Cellar/node/26.7.0/bin/node" "/repo/bin/crew-runner.mjs" claude "/duty"`,
  ].join("\n");
  const pinned = scriptPinnedPaths(old);
  assert.ok(pinned.includes("/opt/homebrew/Cellar/node/26.7.0/bin/node"), JSON.stringify(pinned));
  assert.ok(pinned.includes("/repo/bin/crew-runner.mjs"), JSON.stringify(pinned));
  // paths inside an exported rules value are never treated as launcher programs
  assert.ok(!pinned.some(p => p.includes("patrol.mjs")), JSON.stringify(pinned));

  const fresh = [
    "#!/bin/bash",
    "export PATH='/opt/homebrew/bin:/usr/bin:/bin'",
    ...nodeResolverSnippet().split("\n"),
    `exec "$NODE_BIN" '/repo/bin/crew-runner.mjs' 'claude' '/duty'`,
  ].join("\n");
  assert.deepEqual(scriptPinnedPaths(fresh), ["/repo/bin/crew-runner.mjs", "/duty"]);
});

test("plistProgramArguments returns nothing for a plist without ProgramArguments", () => {
  assert.deepEqual(plistProgramArguments("<plist><dict><key>KeepAlive</key><true/></dict></plist>"), []);
  assert.deepEqual(plistProgramArguments(""), []);
});
