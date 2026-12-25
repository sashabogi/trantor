#!/usr/bin/env node
// #18151: an agent already running in the folder outside Trantor's panes gets no second one beside it.
import { scrubIdentityEnv } from "../drill-env.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { ended } from "../lib/waits.mjs";
import { startTestHub } from "../lib/test-hub.mjs";
import { helperWorld, PROJECT } from "../lib/helper-world.mjs";

scrubIdentityEnv();
let hub, world, terminal;
afterEach(async () => { terminal?.kill("SIGKILL"); await world?.close(); await hub?.stop(); world = hub = terminal = null; });

const tool = (name, body) => { const file = join(world.home, "bin", name); writeFileSync(file, body); chmodSync(file, 0o755); };

async function begin() {
  hub = await startTestHub();
  world = await helperWorld({ hub: hub.base });
  rmSync(world.handoff);
  tool("fake-ps", `#!/bin/sh\ncase "$*" in *-axo*) cat "$HOME/ps.txt";; *) for pid; do :; done; cat "$HOME/cmd.$pid" 2>/dev/null || echo claude;; esac\n`);
  tool("fake-lsof", `#!/bin/sh\nfor a; do [ "$was" = -p ] && list=$a; was=$a; done\nfor p in $(echo "$list" | tr , ' '); do printf 'p%s\\nn%s\\n' "$p" "${world.project}"; done\n`);
}
// Rows: pid ppid pgid tty comm.
const processes = (...rows) => writeFileSync(join(world.home, "ps.txt"), rows.map(row => row.join(" ")).join("\n") + "\n");
const seen = () => ({ TRANTOR_PS_BIN: join(world.home, "bin", "fake-ps"), TRANTOR_LSOF_BIN: join(world.home, "bin", "fake-lsof"),
  TRANTOR_DEV_ROOT: world.home, TRANTOR_TAKEOVER_IDLE_SEC: "5" });
const open = (args = [], extra = {}) => world.run("bin/crew.mjs", ["open", PROJECT, ...args], { extra: { ...seen(), ...extra } });
const started = () => world.herdrState().started?.length || 0;
const emptyPane = () => world.changeHerdr(state => { state.panes = { "W1:p5": { cwd: world.project, agent: false } }; });
const noLeader = async () => { world.claude.kill("SIGKILL"); await ended(world.claude); emptyPane(); };
const runsInTerminal = () => { terminal = spawn("sleep", ["60"], { stdio: "ignore" }); return [terminal.pid, 1, terminal.pid, "ttys009", "claude"]; };
const alive = () => terminal.exitCode === null && terminal.signalCode === null;

test("open starts nothing beside an agent in a Terminal, names it and points to takeover", async () => {
  await begin();
  await noLeader();
  processes(runsInTerminal());
  const ran = await open();
  assert.equal(ran.code, 1, ran.stdout);
  assert.match(ran.stderr, new RegExp(`claude \\(process ${terminal.pid} on ttys009\\) already runs in this folder outside Trantor`));
  assert.match(ran.stderr, /trantor takeover sample/);
  assert.equal(started(), 0);
  assert.ok(alive());
});

test("without a tracked pane open starts nothing either", async () => {
  await begin();
  await noLeader();
  writeFileSync(join(world.bus, "crew-windows.txt"), "");
  processes(runsInTerminal());
  const ran = await open();
  assert.equal(ran.code, 1, ran.stdout);
  assert.equal(started(), 0);
  assert.equal(Object.keys(world.herdr()).length, 1, "no pane was split off");
});

test("a headless run and the pane's own processes are no reason to refuse", async () => {
  await begin();
  await noLeader();
  processes([4001, 1, 4001, "??", "claude"]);
  const ran = await open();
  assert.equal(ran.code, 0, ran.stderr);
  assert.equal(started(), 1);
});

const commandOf = (pid, line) => writeFileSync(join(world.home, `cmd.${pid}`), `${line}\n`);
// Settings > Accounts: the pane runs `trantor provider login claude`, which runs claude to sign in.
const under = command => {
  const claude = runsInTerminal();
  claude[1] = 9002;
  processes([9001, 1, 9001, "ttys009", "node"], [9002, 9001, 9001, "ttys009", "node"], claude);
  commandOf(9001, command);
  commandOf(9002, "node /opt/homebrew/lib/node_modules/trantor/bin/helper.mjs");
};

test("Trantor's own sign-in window is no outside session", async () => {
  await begin();
  await noLeader();
  for (const command of ["node /opt/homebrew/bin/trantor provider login claude", "/opt/homebrew/bin/node /x/trantor/bin/provider.mjs login claude"]) {
    under(command);
    const ran = await open();
    assert.equal(ran.code, 0, `${command}\n${ran.stderr}`);
    terminal.kill("SIGKILL");
    await ended(terminal);
    emptyPane();
  }
});

test("a parent that only mentions the sign-in command in its prompt does not hide a session", async () => {
  await begin();
  await noLeader();
  under("claude -p Leave trantor provider login alone");
  const ran = await open();
  assert.equal(ran.code, 1, ran.stdout);
  assert.equal(started(), 0);
});
