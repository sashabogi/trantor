import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { AGENT_CLIS, checkAgentCliLaunch, probeAgentCli, versionParts } from "../../lib/agent-cli-compatibility.mjs";
import { upElsewhere } from "../../bin/crew/remote-up.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "trantor-cli-version-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  mkdirSync(join(dir, ".agent-bus"));
  const env = { GIT_CEILING_DIRECTORIES: dirname(dir), HOME: dir, PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`, RELAY_PROJECT: "trantor", CREW_HUB: "http://127.0.0.1:1", RELAY_URL: "http://127.0.0.1:1", AGENT_BUS_DIR: join(dir, ".agent-bus"), TRANTOR_NO_KEYCHAIN: "1", CREW_NO_PROC_KILL: "1" };
  const cli = (name, version) => writeFileSync(join(bin, name), `#!/bin/sh\nprintf '%s\\n' '${version}'\n`, { mode: 0o755 });
  // open backgrounds graft; a real indexer can still write while the fixture is removed.
  cli("graft", "");
  const run = (script, args = []) => spawnSync(process.execPath, [join(root, script), ...args], { env, cwd: dir, encoding: "utf8", timeout: 30000 });
  return { dir, bin, env, cli, run, close: () => rmSync(dir, { recursive: true, force: true }) };
}

for (const [cli, minimum, installed, next] of [
  ["codex", "0.157.0", "0.177.3", "0.177.4"],
  ["opencode", "1.16.2", "1.19.6", "1.19.7"],
]) {
  test(`${cli}: deployed version is verified while the next patch still warns`, () => {
    const f = fixture();
    try {
      const spec = AGENT_CLIS.find(row => row.cli === cli);
      assert.equal(spec.minimum, minimum);
      f.cli(cli, cli === "codex" ? `codex-cli ${installed}` : installed);
      assert.equal(probeAgentCli(spec, f).state, "ok");
      checkAgentCliLaunch([cli], { env: f.env, log: () => assert.fail("verified CLI must not warn") });
      f.cli(cli, next);
      assert.equal(probeAgentCli(spec, f).state, "newer_than_verified");
    } finally { f.close(); }
  });
}

for (const spec of AGENT_CLIS) {
  test(`${spec.cli}: fake CLI old, minimum, verified boundary and newer`, () => {
    const f = fixture();
    try {
      for (const [version, state] of [["0.0.1", "below_minimum"], [spec.minimum, "ok"], [spec.verified_up_to, "ok"], ["99.0.0", "newer_than_verified"]]) {
        f.cli(spec.cli, spec.cli === "codex" ? `codex-cli ${version}` : `${version} (CLI)`);
        assert.equal(probeAgentCli(spec, f).state, state);
        const lines = [];
        const launch = () => checkAgentCliLaunch([spec.cli], { env: f.env, log: line => lines.push(line) });
        if (state === "below_minimum") assert.throws(launch, error => ["0.0.1", spec.minimum, spec.minimum_feature, spec.update_command].every(text => error.message.includes(text)));
        else { launch(); assert.equal(lines.length, state === "ok" ? 0 : 1); }
      }
    } finally { f.close(); }
  });
}

test("provider aliases check opencode once; unreadable output is never mistaken for a version", () => {
  const f = fixture();
  try {
    f.cli("opencode", "99.0.0");
    const lines = [];
    checkAgentCliLaunch(["glm", "deepseek", "openrouter"], { env: f.env, log: x => lines.push(x) });
    assert.equal(lines.length, 1);
    for (const raw of ["", "error 1.2.3", "codex-cli nope", "1.2", "1.2.3-dev"]) assert.equal(versionParts(raw), null);
    f.cli("claude", "error 1.2.3");
    assert.equal(probeAgentCli(AGENT_CLIS[0], f).state, "unknown");
    checkAgentCliLaunch(["claude"], { dry: true, env: f.env, log: () => assert.fail("dry run probes nothing") });
  } finally { f.close(); }
});

test("crew up refuses every old CLI before launching or changing seat state", () => {
  const f = fixture();
  try {
    for (const [agent, cli] of [["claude", "claude"], ["codex", "codex"], ["kimi", "kimi"], ["glm", "opencode"]]) {
      f.cli(cli, "0.0.1");
      const result = f.run("bin/crew.mjs", ["up", agent, "--json"]);
      assert.equal(result.status, 1, result.stderr);
      const row = JSON.parse(result.stdout);
      assert.match(row.reason, /0\.0\.1 is installed; Trantor needs/);
      assert.ok(!existsSync(join(f.dir, ".agent-bus", "crew-windows.txt")));
    }
  } finally { f.close(); }
});

test("open gates fresh and empty-pane launches, but permits live reattachment", () => {
  const f = fixture();
  try {
    writeFileSync(join(f.bin, "herdr"), `#!/bin/sh
printf '%s\\n' "$*" >> "$HOME/herdr.log"
case "$1 $2" in
 'workspace list') echo '{"result":{"workspaces":[{"workspace_id":"WS"}]}}';;
 'workspace create') echo '{"result":{"workspace":{"workspace_id":"WS"},"root_pane":{"pane_id":"P"}}}';;
 'pane process-info') printf '{"result":{"process_info":{"foreground_processes":[{"name":"%s"}]}}}' "\${FAKE_AGENT:-zsh}";;
esac
`, { mode: 0o755 });
    const state = join(f.dir, ".agent-bus", "crew-windows.txt");
    for (const [version, status] of [["0.0.1", 1], [AGENT_CLIS[0].minimum, 0], ["99.0.0", 0]]) {
      rmSync(state, { force: true });
      writeFileSync(join(f.dir, "herdr.log"), "");
      f.cli("claude", version);
      const r = f.run("bin/crew.mjs", ["open"]);
      assert.equal(r.status, status, r.stderr);
      const log = readFileSync(join(f.dir, "herdr.log"), "utf8");
      assert.equal(log.includes("pane run"), status === 0);
      assert.equal(r.stderr.includes("newer than verified"), version === "99.0.0");
      if (status === 1) assert.ok(!log.includes("workspace create"));
    }
    f.cli("claude", "0.0.1");
    writeFileSync(join(f.dir, "herdr.log"), "");
    const empty = f.run("bin/crew.mjs", ["open"]);
    assert.equal(empty.status, 1, empty.stderr);
    assert.ok(!readFileSync(join(f.dir, "herdr.log"), "utf8").includes("pane run"));
    f.env.FAKE_AGENT = "claude";
    const live = f.run("bin/crew.mjs", ["open"]);
    assert.equal(live.status, 0, live.stderr);
    assert.ok(!live.stderr.includes("Trantor needs"));
  } finally { f.close(); }
});

test("remote placement preserves the destination's version refusal", async () => {
  const f = fixture();
  try {
    f.cli("codex", "0.0.1");
    const result = await upElsewhere({ project: "trantor", hub: "https://hub.example", env: { RELAY_SESSION: "test" } }, "remote", ["codex"], {
      placements: async () => [{ label: "remote", available: true, ssh: "fake-host" }], sync: () => {},
      run: (_command, args) => {
        assert.match(args.at(-1), /TRANTOR_UP_HERE=1/);
        // Execute the same up command in the destination's fake CLI environment.
        return f.run("bin/crew.mjs", ["up", "codex", "--json"]).stdout.trim();
      },
      get: () => assert.fail("refusal must not verify a launched seat"),
    });
    assert.equal(result.ok, false);
    assert.match(result.reason, /codex 0\.0\.1.*codex update/);
  } finally { f.close(); }
});

test("remote success forwards the newer-version line without corrupting JSON", async () => {
  const f = fixture();
  const lines = [];
  const original = console.error;
  try {
    // SSH stands in for a destination that launched successfully with a newer CLI.
    writeFileSync(join(f.bin, "ssh"), `#!/bin/sh
printf '%s\\n' 'codex 99.0.0 is newer than verified by Trantor (up to 0.157.0).' >&2
printf '%s\\n' '{"ok":true,"seat":"codex"}'
`, { mode: 0o755 });
    console.error = line => lines.push(line);
    const result = await upElsewhere({ project: "trantor", hub: "https://hub.example", env: { ...f.env, RELAY_SESSION: "test" } }, "remote", ["codex"], {
      placements: async () => [{ label: "remote", available: true, ssh: "fake-host" }], sync: () => {},
      get: async () => ({ ok: true, json: { peers: [{ session: "codex:trantor", machine: "remote", online: true }] } }),
    });
    assert.equal(result.ok, true);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /newer than verified/);
  } finally { console.error = original; f.close(); }
});
