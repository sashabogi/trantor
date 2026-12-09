import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { rebootRestoreStatus } from "../../lib/restore-status.mjs";
import { offerRestore, restoreOrchestrators } from "../../bin/crew/restore.mjs";
import { rebootRestore, PROBES } from "../../lib/canary/probes.mjs";
import { restoreScriptBody } from "../../bin/herdr-agent.mjs";
import { loadRegistry, validateRegistry } from "../../lib/canary/registry.mjs";

const root = resolve(".agent-bus-out");
mkdirSync(root, { recursive: true });
function fixture() {
  const home = mkdtempSync(join(root, "reboot-"));
  const bus = join(home, ".agent-bus");
  const agents = join(home, "Library", "LaunchAgents");
  mkdirSync(bus); mkdirSync(agents, { recursive: true });
  const config = data => writeFileSync(join(bus, "config.json"), JSON.stringify(data));
  const readText = path => { try { return readFileSync(path, "utf8"); } catch (error) { if (error.code === "ENOENT") return null; throw error; } };
  return { home, bus, agents, config, readText, platform: "darwin", close: () => rmSync(home, { recursive: true, force: true }) };
}
test("reboot includes running tracked projects but excludes frozen, dismissed and untracked projects", () => {
  const f = fixture();
  try {
    f.config({ resumeOnRestore: ["live", "frozen", "dismissed", "absent"], frozenProjects: ["frozen"], dismissedSessions: [{ project: "dismissed", sessionId: "s1" }] });
    writeFileSync(join(f.bus, "crew-windows.txt"), ["live", "frozen", "dismissed"].map(p => p + "\torch\t__orch__\tpane").join("\n"));
    writeFileSync(join(f.bus, "orch-sessions.txt"), "dismissed\ts1\n");
    assert.deepEqual(rebootRestoreStatus(f).projects, ["live"]);
    assert.equal(rebootRestoreStatus(f).summary, "a reboot would restore: live");
    writeFileSync(join(f.agents, "trantor-herdr-restore.sh"), restoreScriptBody({ herdr: "/home/user/.local/bin/herdr" }));
    assert.equal(rebootRestore(f).status, "pass");
    assert.match(rebootRestore(f).detail, /a reboot would restore: live/);
    writeFileSync(join(f.agents, "trantor-herdr-restore.sh"), '# PATH="$(dirname "$HERDR_BIN"):$PATH"\nPATH=/usr/bin\n');
    assert.equal(rebootRestore(f).status, "fail");
    assert.match(rebootRestore(f).detail, /trantor herdr refresh-restore/);
  } finally { f.close(); }
});
test("empty opt-in is explicit; invalid state fails; Linux is skipped", () => {
  const f = fixture();
  try {
    assert.equal(rebootRestoreStatus(f).summary, "nothing: no project opted in");
    assert.equal(rebootRestore(f).status, "fail");
    f.config({ resumeOnRestore: ["untracked"] });
    assert.match(rebootRestoreStatus(f).summary, /nothing: no eligible/);
    writeFileSync(join(f.bus, "config.json"), "{broken");
    assert.equal(rebootRestore(f).status, "fail");
    assert.equal(rebootRestore({ ...f, platform: "linux" }).status, "skip");
    assert.equal(validateRegistry(loadRegistry(), PROBES).ok, true);
  } finally { f.close(); }
});
test("yes/no prompts are remembered, preserve config, and dry/noninteractive opens do not prompt", async () => {
  for (const answer of ["yes", "no"]) {
    const f = fixture();
    try {
      f.config({ unrelated: 42 });
      let calls = 0;
      const options = { input: { isTTY: true }, output: { isTTY: true }, ask: async () => { calls++; return answer; } };
      const ctx = { home: f.home, project: "one", dry: false };
      await offerRestore({ ...ctx, dry: true }, options);
      await offerRestore(ctx, { ...options, input: { isTTY: false } });
      assert.equal(calls, 0);
      await offerRestore(ctx, options);
      await offerRestore(ctx, options);
      assert.equal(calls, 1);
      const cfg = JSON.parse(f.readText(join(f.bus, "config.json")));
      assert.equal(cfg.unrelated, 42);
      assert.equal(cfg.resumeOnRestore?.includes("one") || false, answer === "yes");
      await restoreOrchestrators(ctx, ["disable", "two"]);
      await offerRestore({ ...ctx, project: "two" }, options);
      assert.equal(calls, 1);
    } finally { f.close(); }
  }
});
test("refresh rewrites only the installed script, without invoking herdr or launchctl", () => {
  const f = fixture();
  try {
    const plist = join(f.agents, "com.trantor.herdr.plist");
    writeFileSync(plist, "existing launch agent");
    const bin = join(f.home, "herdr");
    writeFileSync(bin, "#!/bin/sh\nexit 99\n", { mode: 0o755 });
    const result = spawnSync(process.execPath, [resolve("bin/herdr-agent.mjs"), "refresh-restore"], {
      env: { ...process.env, HOME: f.home, TRANTOR_HERDR_BIN: bin }, encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(f.readText(plist), "existing launch agent");
    assert.equal(rebootRestoreStatus(f).pathFixed, true);
    assert.ok(f.readText(join(f.agents, "trantor-herdr-restore.sh")).includes(bin));
  } finally { f.close(); }
});
