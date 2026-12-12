// #14850: swapping a seat that runs on another machine places the replacement on THAT machine.
// The operator swapped glm-5 (on remotehost) to qwen from the Mac and the replacement started on the
// Mac. The fakes sit at the hub roster read and the ssh call.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { remoteSwapArgs, seatDirHere, swapElsewhere } from "../../bin/crew/remote-swap.mjs";
import { swapOptions } from "../../bin/crew/swap.mjs";

const out = resolve(".agent-bus-out");
mkdirSync(out, { recursive: true });
const dir = mkdtempSync(join(out, "crew-remote-swap-"));
const ctx = { project: "trantor", env: {}, seatDir: dir };
const config = { machineLabel: "mac", machines: { remotehost: { ssh: "remotehost" } } };
const quiet = async fn => { const log = console.log; console.log = () => {}; try { return await fn(); } finally { console.log = log; } };

function world({ from = { online: true, machine: "remotehost" }, joinsOn = "remotehost", remote } = {}) {
  const calls = { ssh: [], sync: [] };
  let swapped = false;
  return {
    calls,
    deps: {
      config, pause: async () => {}, registerTimeoutMs: 3000,
      now: (() => { let t = 0; return () => (t += 1000); })(),
      peer: async (_ctx, persona) => {
        if (persona === "glm-5") return swapped ? null : from && { session: "glm-5:trantor", ...from };
        return swapped && joinsOn ? { session: `${persona}:trantor`, online: true, machine: joinsOn } : null;
      },
      sync: (route, opts) => {
        calls.sync.push(`${route} ${opts.machine}`);
        return { status: "skipped", reason: "missing" };
      },
      ssh: (_ctx, dest, args) => {
        assert.equal(calls.sync.length, 1);
        calls.ssh.push(`${dest} ${args.join(" ")}`);
        const result = remote ?? { ok: true, action: "swap", seat: "glm-5", to: "qwen-2", moved: [7] };
        if (result.ok) swapped = true;
        return result;
      },
    },
  };
}
let passed = 0;
const ok = label => { passed++; console.log(`ok ${passed} - ${label}`); };

try {
  {
    const w = world();
    const result = await quiet(() => swapElsewhere(ctx, swapOptions(["glm-5", "qwen"]), w.deps));
    assert.deepEqual(w.calls.sync, ["remotehost remotehost"]);
    assert.deepEqual(w.calls.ssh, ["remotehost glm-5 qwen --task code --difficulty medium"]);
    assert.equal(result.ok, true);
    assert.equal(result.to, "qwen-2");
    assert.equal(result.machine, "remotehost");
    assert.deepEqual(result.moved, [7]);
    ok("a remotehost seat is swapped on remotehost, and the swap counts once the replacement is online there");
  }
  {
    const w = world({ joinsOn: "mac" });
    const result = await quiet(() => swapElsewhere(ctx, swapOptions(["glm-5", "qwen"]), w.deps));
    assert.equal(result.ok, false);
    assert.match(result.reason, /qwen-2 is online on mac on the bus, not on remotehost/);
    ok("a replacement that registers from the wrong machine fails the swap with where it landed");
  }
  {
    const w = world({ joinsOn: "" });
    const result = await quiet(() => swapElsewhere(ctx, swapOptions(["glm-5", "qwen"]), w.deps));
    assert.equal(result.ok, false);
    assert.match(result.reason, /qwen-2 is not online on the bus/);
    ok("a replacement that never joins the bus fails the swap");
  }
  {
    const w = world({ remote: { ok: false, action: "swap", seat: "glm-5", to: "qwen-2", moved: [], reason: "opencode CLI not found on PATH; old seat unchanged" } });
    const result = await quiet(() => swapElsewhere(ctx, swapOptions(["glm-5", "qwen"]), w.deps));
    assert.equal(result.ok, false);
    assert.match(result.reason, /^remotehost: opencode CLI not found/);
    ok("the remote machine's refusal comes back with its reason, prefixed by the machine");
  }
  {
    const w = world({ from: { online: true, machine: "studio" } });
    const result = await quiet(() => swapElsewhere(ctx, swapOptions(["glm-5", "qwen"]), w.deps));
    assert.equal(result.ok, false);
    assert.match(result.reason, /runs on studio and this machine has no ssh route.*machines\.studio\.ssh/);
    assert.deepEqual(w.calls.ssh, []);
    assert.deepEqual(w.calls.sync, []);
    ok("a seat on a machine with no ssh route is refused before anything starts");
  }
  for (const [label, from] of [["offline", { online: false, machine: "remotehost" }], ["here", { online: true, machine: "mac" }], ["unlabelled", { online: true }], ["absent", null]]) {
    const w = world({ from });
    assert.equal(await quiet(() => swapElsewhere(ctx, swapOptions(["glm-5", "qwen"]), w.deps)), null);
    assert.deepEqual(w.calls.ssh, []);
    assert.deepEqual(w.calls.sync, []);
    ok(`an old seat that is ${label} swaps on this machine`);
  }
  {
    const w = world();
    const result = await quiet(() => swapElsewhere(ctx, { ...swapOptions(["glm-5", "qwen"]), model: "x;rm -rf ~" }, w.deps));
    assert.equal(result.ok, false);
    assert.match(result.reason, /not safe to send/);
    assert.deepEqual(w.calls.ssh, []);
    assert.deepEqual(w.calls.sync, []);
    ok("an argument with shell metacharacters never reaches ssh");
  }
  assert.deepEqual(remoteSwapArgs(swapOptions(["glm-5", "opencode:qwen/qwen3.8-flash", "--provider", "qwen", "--difficulty", "hard"])),
    ["glm-5", "opencode:qwen/qwen3.8-flash", "--provider", "qwen", "--task", "code", "--difficulty", "hard"]);
  ok("the remote swap repeats the provider, model, task and difficulty");
  {
    const ps = { status: 0, stdout: "node /x/bin/crew-runner.mjs other /a\nnode /usr/lib/trantor/bin/crew-runner.mjs glm-5 /home/crew/development/trantor\n" };
    assert.equal(seatDirHere(ctx, "glm-5", () => ps), "/home/crew/development/trantor");
    assert.equal(seatDirHere(ctx, "kimi-9", () => ps), "");
    writeFileSync(join(dir, "trantor-kimi-9.runner.json"), JSON.stringify({ label: "kimi-swap-1", dir: "/home/crew/dev/trantor" }));
    assert.equal(seatDirHere(ctx, "kimi-9", () => ps), "/home/crew/dev/trantor");
    ok("the remote machine finds the old seat's checkout from its runner, or the swap's runner record");
  }
  console.log(`1..${passed}`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
