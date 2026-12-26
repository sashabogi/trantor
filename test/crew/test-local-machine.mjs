import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { continueParkedSeat } from "../../bin/crew/continue.mjs";
import { stopElsewhere } from "../../bin/crew/remote-down.mjs";
import { swapElsewhere } from "../../bin/crew/remote-swap.mjs";
import { takeMachine } from "../../bin/crew/remote-up.mjs";
import { down } from "../../bin/crew/state.mjs";
import { swapOptions } from "../../bin/crew/swap.mjs";

const out = resolve(".agent-bus-out");
mkdirSync(out, { recursive: true });
const home = mkdtempSync(join(out, "local-machine-"));
after(() => rmSync(home, { recursive: true, force: true }));
process.env.RELAY_HOST_ID = "Studio-Host";
process.env.AGENT_BUS_DIR = home;
const config = { machineLabel: "studio-mac", machines: { linuxbox: { ssh: "linuxbox" }, "STUDIO-HOST": { ssh: "other" } } };
writeFileSync(join(home, "config.json"), JSON.stringify(config));
const ctx = { home, statePath: join(home, "windows"), env: { AGENT_BUS_DIR: home }, project: "drill", hub: "http://fixture" };

test("up consumes a local label or host ID while retaining remote placement", () => {
  for (const id of ["studio-mac", "Studio-Host", "studio-host", "here"]) {
    const placement = takeMachine(["--machine", id, "codex", "--await-contract"]);
    assert.equal(placement.machine, "");
    assert.deepEqual(placement.args, ["codex", "--await-contract"]);
  }
  assert.deepEqual(takeMachine(["codex", "--machine", "linuxbox"]), { args: ["codex"], machine: "linuxbox" });
  assert.equal(takeMachine(["codex", "--machine", "STUDIO-HOST"]).machine, "STUDIO-HOST");
  assert.throws(() => takeMachine(["--machine", "studio-mac", "--machine", "linuxbox"]), /one known machine/);
});

test("the parked swap suggestion launches locally and transfers to the idle replacement", async () => {
  const options = swapOptions(["codex-1", "codex", "--keep-parked", "--machine", "Studio-Host", "--difficulty", "hard"]);
  const peers = [{ session: "codex-1:drill", status: "parked (exhausted)" }];
  const result = await continueParkedSeat(ctx, options, {
    get: async () => ({ ok: true, json: { peers } }),
    run: async args => {
      assert.deepEqual(args, ["up", "codex", "--await-contract", "--difficulty", "hard", "--machine", "here"]);
      peers.push({ session: "codex-2:drill", phase: "idle", online: true });
      return { seat: "codex-2" };
    },
    post: async (url, body) => {
      assert.equal(body.readySession, "codex-2:drill");
      return { ok: true, json: { ok: true, moved: [17] } };
    },
  });
  assert.equal(result.keptParked, true);
  assert.deepEqual(result.moved, [17]);
});

test("ordinary swap accepts a local target and keeps the remote placement restriction", () => {
  const args = ["codex-1", "codex", "--machine"];
  assert.equal(swapOptions([...args, "studio-mac"]).local, true);
  assert.throws(() => swapOptions([...args, "linuxbox"]), /requires --keep-parked/);
  assert.equal(swapOptions([...args, "linuxbox", "--keep-parked"]).machine, "linuxbox");
});

test("local down targets only the named seat and never searches elsewhere", async () => {
  const removed = [], signals = [];
  let running = true;
  const deps = {
    processes: () => running ? [99999999] : [],
    signal: (pids, signal) => { assert.deepEqual(pids, [99999999]); signals.push(signal); running = false; },
    pause: async () => {},
    elsewhere: () => assert.fail("unexpected remote lookup"),
    unregister: async (_, project, name) => { removed.push(name); return { removed: true }; },
  };
  const args = ["codex-1", "--machine", "studio-mac"];
  assert.equal(await down(ctx, args, {}, deps), 0);
  assert.equal(await down(ctx, args, {}, { ...deps, processes: () => [] }), 1);
  await assert.rejects(down(ctx, ["--machine", "linuxbox", "codex-1"], {}, deps), /local machine/);
  assert.deepEqual(removed, ["codex-1"]);
  assert.deepEqual(signals, ["SIGTERM"]);
});

test("swap and down recognize an existing local runner advertising its host ID", async () => {
  const deps = { config, peer: async () => ({ online: true, machine: "Studio-Host" }), ssh: () => assert.fail("unexpected SSH") };
  assert.equal(await swapElsewhere(ctx, swapOptions(["codex-1", "codex"]), deps), null);
  assert.equal(await stopElsewhere(ctx, "codex-1", deps), null);
});
