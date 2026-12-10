// #15497: Login Items names a background item after its ProgramArguments[0], so every Trantor
// plist must run one named <bus>/launchers/trantor-* file, never /bin/bash. Builds all eight into
// a scratch bus; each launcher body must be exactly what the old plist's `bash -c` ran.
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { stableNodeExec, plistProgramArguments, plistPinnedPaths, scriptPinnedPaths } from "../../lib/launch-node.mjs";
import { programArgumentsXml, serviceLauncherPath, writeServiceLauncher } from "../../lib/launchd.mjs";
import { canaryPlist, canaryLauncherBody, CANARY_LABEL } from "../../lib/canary/canary.mjs";
import { launchdPlist, diskLauncherBody } from "../../lib/disk.mjs";
import { guardianPlist, guardianLauncherBody, GUARDIAN_LABEL } from "../../lib/guardian/service.mjs";
import { keepalivePlist, wakeNudgeLauncherBody } from "../../bin/wake-nudge.mjs";
import { balancesPlist, balancesLauncherBody } from "../../bin/balances-agent.mjs";
import { keepalivePlistBody, launcherBody as dutyLauncherBody } from "../../bin/duty.mjs";
import { plistBody as herdrPlist, launcherBody as herdrLauncherBody } from "../../bin/herdr-agent.mjs";
import { plistBody as seatsPlist, launcherBody as seatsLauncherBody } from "../../bin/seats.mjs";

const ROOT = new URL("../..", import.meta.url).pathname;
const out = join(ROOT, ".agent-bus-out", "launchers");
mkdirSync(out, { recursive: true });
const dir = mkdtempSync(join(out, "named-"));
const bus = join(dir, "bus&amp");
const home = join(dir, "home");
const PATH = "/opt/homebrew/bin:/usr/bin:/bin";
const quote = (v) => `'${String(v).replaceAll("'", `'\\''`)}'`;
const repo = (...p) => join("/repo", ...p);
const restore = "/Users/x/Library/LaunchAgents/trantor-herdr-restore.sh";

// Each row: the label, the launcher name, the plist the writer produces for this bus, the body
// the installer writes into the launcher, and the command the old plist ran through `bash -c`
// (spelled out here, never derived from the new helpers, so a drift in either side shows).
const launcher = (name) => serviceLauncherPath(bus, name);
const SERVICES = [
  { label: CANARY_LABEL, name: "trantor-canary",
    plist: canaryPlist({ busDir: bus, home, path: PATH }),
    body: canaryLauncherBody(repo("bin", "canary.mjs")),
    old: stableNodeExec(repo("bin", "canary.mjs"), ["--daily"]) },
  { label: "com.trantor.disk", name: "trantor-disk",
    plist: launchdPlist({ bus, logPath: join(home, "disk.log"), path: PATH }),
    body: diskLauncherBody(repo("bin", "disk.mjs")),
    old: stableNodeExec(repo("bin", "disk.mjs"), ["--daily"]) },
  { label: GUARDIAN_LABEL, name: "trantor-resource-guardian",
    plist: guardianPlist({ bus, home, path: PATH }),
    body: guardianLauncherBody({ hub: "http://127.0.0.1:4477", duty: "claude:trantor-duty", script: repo("bin", "resource-guardian.mjs") }),
    old: stableNodeExec(repo("bin", "resource-guardian.mjs"), ["run", "--hub", "http://127.0.0.1:4477", "--duty", "claude:trantor-duty"]) },
  { label: "com.trantor.wake-nudge", name: "trantor-wake-nudge",
    plist: keepalivePlist({ bus, home, path: PATH }),
    body: wakeNudgeLauncherBody({ hub: "http://127.0.0.1:4477", script: repo("bin", "wake-nudge.mjs") }),
    old: stableNodeExec(repo("bin", "wake-nudge.mjs"), ["run", "--hub", "http://127.0.0.1:4477"]) },
  { label: "com.trantor.balances", name: "trantor-balances",
    plist: balancesPlist({ bus, home, path: PATH, context: { session: "Workstation-A:trantor", project: "trantor" } }),
    body: balancesLauncherBody(repo("bin", "balances-agent.mjs")),
    old: stableNodeExec(repo("bin", "balances-agent.mjs"), ["run"]) },
  { label: "com.trantor.duty", name: "trantor-duty",
    plist: keepalivePlistBody(launcher("trantor-duty")),
    body: dutyLauncherBody({ PATH }),
    // the duty plist always exec'd a script; that script's body is what moves, minus its shebang
    old: null },
  { label: "com.trantor.herdr", name: "trantor-herdr", login: true,
    plist: herdrPlist(launcher("trantor-herdr")),
    body: herdrLauncherBody("/opt/herdr", restore),
    // the old one-liner, one command per line so the doctor reads the exec line
    old: `/bin/bash ${quote(restore)} >/dev/null 2>&1 &\n${quote("/opt/herdr")} status 2>/dev/null | grep -q 'status: running' && exit 0\nexec ${quote("/opt/herdr")} server` },
  { label: "com.trantor.seats", name: "trantor-seats", login: true,
    plist: seatsPlist(60, launcher("trantor-seats")),
    body: seatsLauncherBody(60, "/opt/homebrew/bin/trantor"),
    old: `sleep 60\nexec ${quote("/opt/homebrew/bin/trantor")} seats up --login` },
];

for (const s of SERVICES) writeServiceLauncher({ bus, name: s.name, body: s.body, login: s.login });

test("all eight Trantor services are covered, each with its own label and launcher", () => {
  assert.equal(SERVICES.length, 8);
  assert.equal(new Set(SERVICES.map((s) => s.label)).size, 8);
  assert.equal(new Set(SERVICES.map((s) => s.name)).size, 8);
  for (const s of SERVICES) assert.ok(s.plist.includes(`<key>Label</key><string>${s.label}</string>`), s.label);
});

for (const s of SERVICES) {
  test(`${s.label}: ProgramArguments is exactly one executable <bus>/launchers/${s.name}`, () => {
    assert.match(s.name, /^trantor-/);
    const path = launcher(s.name);
    assert.deepEqual(plistProgramArguments(s.plist), [path]);
    assert.ok(!s.plist.includes("/bin/bash"), "a plist that names /bin/bash shows up in Login Items as \"bash\"");
    // the bus path carries an &: the plist escapes it and still names the one file
    assert.ok(s.plist.includes(programArgumentsXml(path)));
    assert.ok(s.plist.includes("bus&amp;amp/launchers/"), "the launcher path is XML-escaped");
    // the doctor's plist check sees exactly the launcher as the must-exist program
    assert.deepEqual(plistPinnedPaths(s.plist), [path]);
  });

  test(`${s.label}: the launcher has a #!/bin/bash first line, mode 0755 and the old body`, () => {
    const text = readFileSync(launcher(s.name), "utf8");
    const [first, ...rest] = text.split("\n");
    // herdr and seats ran `bash -lc`, so their launchers keep the login shell
    assert.equal(first, s.login ? "#!/bin/bash -l" : "#!/bin/bash");
    assert.equal(statSync(launcher(s.name)).mode & 0o777, 0o755);
    const body = rest.join("\n");
    if (s.old != null) assert.equal(body, `${s.old}\n`);
    else {
      assert.match(body, /^# written by `trantor duty up`/);
      assert.match(body, /export PATH='\/opt\/homebrew\/bin:\/usr\/bin:\/bin'/);
      assert.match(body, /exec "\$NODE_BIN" '[^']*\/bin\/crew-runner\.mjs' 'claude' '[^']*\/trantor-duty'\n$/);
    }
    assert.ok(!text.slice(1).includes("#!"), "exactly one shebang");
    assert.doesNotMatch(text, /\/Cellar\/node\/\d/);
  });
}

test("the doctor sees each launcher's own programs, never its node", () => {
  for (const s of SERVICES) {
    const pinned = scriptPinnedPaths(readFileSync(launcher(s.name), "utf8"));
    assert.ok(!pinned.some((p) => /\/node$/.test(p)), `${s.name}: ${JSON.stringify(pinned)}`);
    assert.ok(pinned.length >= 1, `${s.name} pins the program it execs`);
    if (s.name === "trantor-herdr") assert.deepEqual(pinned, ["/opt/herdr"]);
    if (s.name === "trantor-seats") assert.deepEqual(pinned, ["/opt/homebrew/bin/trantor"]);
  }
});

test("a reinstall rewrites the launcher in place and restores its mode", () => {
  const path = launcher("trantor-disk");
  writeFileSync(path, "stale\n", { mode: 0o600 });
  writeServiceLauncher({ bus, name: "trantor-disk", body: diskLauncherBody(repo("bin", "disk.mjs")) });
  assert.equal(readFileSync(path, "utf8"), `#!/bin/bash\n${stableNodeExec(repo("bin", "disk.mjs"), ["--daily"])}\n`);
  assert.equal(statSync(path).mode & 0o777, 0o755);
});

test("plutil accepts every plist", { skip: process.platform !== "darwin" }, () => {
  for (const s of SERVICES) {
    const file = join(dir, `${s.label}.plist`);
    writeFileSync(file, s.plist);
    assert.match(execFileSync("plutil", ["-lint", file], { encoding: "utf8" }), /OK/, s.label);
  }
});

test.after(() => rmSync(dir, { recursive: true, force: true }));
