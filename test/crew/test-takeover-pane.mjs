#!/usr/bin/env node
// #18151: a takeover ends nothing before it knows the pane can be opened, and counts no pane session as a Terminal one.
import { scrubIdentityEnv } from "../drill-env.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { startTestHub } from "../lib/test-hub.mjs";
import { helperWorld, PROJECT, turnEnded } from "../lib/helper-world.mjs";

scrubIdentityEnv();
let hub, world, terminal;
afterEach(async () => { terminal?.kill("SIGKILL"); await world?.close(); await hub?.stop(); world = hub = terminal = null; });

const NEWER = "from-terminal";
const tool = (name, body) => { const file = join(world.home, "bin", name); writeFileSync(file, body); chmodSync(file, 0o755); };

async function begin() {
  hub = await startTestHub();
  world = await helperWorld({ hub: hub.base });
  rmSync(world.handoff);
  tool("fake-ps", `#!/bin/sh\ncase "$*" in *-axo*) cat "$HOME/ps.txt";; *) echo claude;; esac\n`);
  tool("fake-lsof", `#!/bin/sh\nfor a; do [ "$was" = -p ] && list=$a; was=$a; done\nfor p in $(echo "$list" | tr , ' '); do printf 'p%s\\nn%s\\n' "$p" "${world.project}"; done\n`);
}
// Rows: pid ppid pgid tty comm.
const processes = (...rows) => writeFileSync(join(world.home, "ps.txt"), rows.map(row => row.join(" ")).join("\n") + "\n");
const seen = () => ({ TRANTOR_PS_BIN: join(world.home, "bin", "fake-ps"), TRANTOR_LSOF_BIN: join(world.home, "bin", "fake-lsof"),
  TRANTOR_DEV_ROOT: world.home, TRANTOR_TAKEOVER_IDLE_SEC: "5" });
const takeover = (extra = {}) => world.run("bin/takeover.mjs", [PROJECT], { extra: { ...seen(), ...extra } });
const started = () => world.herdrState().started?.length || 0;
const runsInTerminal = () => { terminal = spawn("sleep", ["60"], { stdio: "ignore" }); return [terminal.pid, 1, terminal.pid, "ttys009", "claude"]; };
const alive = () => terminal.exitCode === null && terminal.signalCode === null;

function transcript(id, agoSec) {
  const file = join(world.folder, `${id}.jsonl`);
  writeFileSync(file, JSON.stringify(turnEnded()) + "\n");
  const when = new Date(Date.now() - agoSec * 1000);
  utimesSync(file, when, when);
}

test("takeover does not count the pane's session, also when it leads no process group", async () => {
  await begin();
  processes([world.claude.pid, 4000, 4000, "ttys001", "claude"], runsInTerminal());
  transcript("old-session", 900);
  transcript(NEWER, 60);
  const ran = await world.run("bin/takeover.mjs", [PROJECT, "--dry-run"], { extra: seen() });
  assert.match(ran.stdout, new RegExp(`takeover \\(sid ${NEWER}, pid ${terminal.pid}\\)`), ran.stdout + ran.stderr);
});

test("takeover ends nothing when the pane may not be opened", async () => {
  await begin();
  processes([world.claude.pid, 1, world.claude.pid, "ttys001", "claude"], runsInTerminal());
  transcript("old-session", 900);
  transcript(NEWER, 60);
  const ran = await takeover({ TRANTOR_ORCH: "another" });
  assert.equal(ran.code, 2, ran.stdout);
  assert.match(ran.stdout, /nothing was ended.*badged for 'another'/s);
  assert.ok(alive());
  assert.ok(world.running());
});

test("takeover ends an idle pane session and resumes the Terminal conversation there", async () => {
  await begin();
  processes([world.claude.pid, 1, world.claude.pid, "ttys001", "claude"], runsInTerminal());
  transcript("old-session", 900);
  transcript(NEWER, 60);
  // The fake ps keeps listing what has ended, the real one would not.
  terminal.once("exit", () => processes([world.claude.pid, 1, world.claude.pid, "ttys001", "claude"]));
  world.claude.once("exit", () => processes());
  const ran = await takeover();
  assert.equal(ran.code, 0, ran.stdout + ran.stderr);
  assert.equal(alive(), false);
  assert.ok(existsSync(join(world.home, "asked-to-leave")), "the pane's session was asked to leave");
  assert.equal(started(), 1);
  assert.match(world.herdr()["W1:p1"].command, new RegExp(`--resume'? '?${NEWER}`));
});

test("takeover leaves both alone while the pane's session works", async () => {
  await begin();
  processes([world.claude.pid, 1, world.claude.pid, "ttys001", "claude"], runsInTerminal());
  // Dated ahead, so it counts as just written however long a loaded machine takes to get to it.
  transcript("old-session", -600);
  transcript(NEWER, 60);
  const ran = await takeover();
  assert.equal(ran.code, 2, ran.stdout);
  assert.match(ran.stdout, /the session in the project's pane is busy/);
  assert.ok(alive());
  assert.ok(world.running());
});
