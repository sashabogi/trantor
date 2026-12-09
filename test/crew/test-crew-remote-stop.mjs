// #14843: Stop seat on a seat that runs on another machine. The Mac has no crew row and no process
// for a remotehost seat; `down` used to delete its hub row and report it stopped while its runner kept
// going. The fakes sit at the hub roster read, the ssh call and the hub-row delete.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { down } from "../../bin/crew/state.mjs";
import { DOWN_HERE_ENV, stopElsewhere } from "../../bin/crew/remote-down.mjs";

const out = resolve(".agent-bus-out");
mkdirSync(out, { recursive: true });
const dir = mkdtempSync(join(out, "crew-remote-stop-"));
const ctx = { project: "trantor", statePath: join(dir, "crew-windows.txt"), env: { CREW_NO_PROC_KILL: "1" }, dry: false };
const adapters = { herdr: { closePane() {}, closeWorkspace() {} } };
const config = { machineLabel: "mac", machines: { remotehost: { ssh: "remotehost" } } };
const quiet = async fn => { const log = console.log, err = console.error, lines = []; console.log = s => lines.push(String(s)); console.error = s => lines.push(String(s)); try { return { value: await fn(), lines }; } finally { console.log = log; console.error = err; } };

// A roster that drops the seat once the remote stop ran (or never, to prove the bus check).
function world({ machine = "remotehost", online = true, leaves = true, remote = { ok: true } } = {}) {
  const calls = { ssh: [], peer: 0 };
  let stopped = false;
  return {
    calls,
    deps: {
      config, pause: async () => {}, leaveTimeoutMs: 3000,
      now: (() => { let t = 0; return () => (t += 1000); })(),
      peer: async () => {
        calls.peer++;
        if (stopped && leaves) return null;
        const row = { session: "kimi-9:trantor", online };
        if (machine) row.machine = machine;
        return row;
      },
      ssh: (_ctx, dest, persona) => { calls.ssh.push(`${dest} ${persona}`); if (remote.ok) stopped = true; return remote; },
    },
  };
}
let passed = 0;
const ok = label => { passed++; console.log(`ok ${passed} - ${label}`); };

try {
  {
    const w = world();
    const removed = [];
    const { value, lines } = await quiet(() => down(ctx, ["kimi-9"], adapters, {
      processes: () => [], unregister: async (_c, _p, persona) => { removed.push(persona); return { removed: true }; },
      removeWorktree: async () => ({ status: "missing" }), elsewhere: (c, p) => stopElsewhere(c, p, w.deps),
    }));
    assert.equal(value, 0);
    assert.deepEqual(w.calls.ssh, ["remotehost kimi-9"]);
    assert.deepEqual(removed, [], "the Mac must not delete a live remote seat's hub row");
    assert.match(lines.at(-1), /kimi-9 \(on remotehost\) stopped/);
    ok("a live remotehost seat is stopped on remotehost over ssh, and the Mac leaves its hub row alone");
  }
  {
    const w = world({ leaves: false });
    const removed = [];
    const { value, lines } = await quiet(() => down(ctx, ["kimi-9"], adapters, {
      processes: () => [], unregister: async (_c, _p, persona) => { removed.push(persona); return { removed: true }; },
      removeWorktree: async () => ({ status: "missing" }), elsewhere: (c, p) => stopElsewhere(c, p, w.deps),
    }));
    assert.equal(value, 1);
    assert.deepEqual(removed, []);
    assert.match(lines.at(-1), /remotehost reported kimi-9 stopped, but it is still online on the bus/);
    ok("a remote stop that leaves the seat on the bus fails with that reason instead of reporting stopped");
  }
  {
    const w = world({ remote: { ok: false, reason: "Permission denied (publickey)" } });
    const { value, lines } = await quiet(() => down(ctx, ["kimi-9"], adapters, {
      processes: () => [], unregister: async () => { throw new Error("must not unregister"); },
      removeWorktree: async () => ({ status: "missing" }), elsewhere: (c, p) => stopElsewhere(c, p, w.deps),
    }));
    assert.equal(value, 1);
    assert.match(lines.at(-1), /kimi-9 is still running; the stop failed on remotehost: Permission denied \(publickey\)/);
    ok("an ssh failure is the reason the stop reports");
  }
  {
    const w = world({ machine: "spare" });
    const r = await quiet(() => stopElsewhere(ctx, "kimi-9", w.deps));
    assert.match(r.value.error, /runs on spare and this machine has no ssh route to it: set machines\.spare\.ssh/);
    assert.deepEqual(w.calls.ssh, []);
    ok("a seat on a machine with no ssh route names the missing config");
  }
  {
    const w = world({ machine: null });
    const r = await quiet(() => stopElsewhere(ctx, "kimi-9", w.deps));
    assert.deepEqual(r.value, { stopped: true, machine: "remotehost" });
    ok("an unlabelled live seat is tried on each configured machine");
  }
  {
    const w = world({ machine: null, remote: { ok: false, reason: "— stop incomplete: kimi-9 is not running on this machine; nothing was stopped" } });
    assert.equal((await quiet(() => stopElsewhere(ctx, "kimi-9", w.deps))).value, null);
    const lone = world({ machine: null });
    assert.equal((await quiet(() => stopElsewhere(ctx, "kimi-9", { ...lone.deps, config: {} }))).value, null);
    assert.deepEqual(lone.calls.ssh, []);
    ok("an unlabelled row no machine runs is a ghost: the stale-row cleanup still applies");
  }
  {
    const offline = world({ online: false });
    assert.equal((await quiet(() => stopElsewhere(ctx, "kimi-9", offline.deps))).value, null);
    const mine = world({ machine: "mac" });
    assert.equal((await quiet(() => stopElsewhere(ctx, "kimi-9", mine.deps))).value, null);
    assert.deepEqual([...offline.calls.ssh, ...mine.calls.ssh], []);
    ok("an offline row, or one labelled with this machine, keeps the stale-row cleanup");
  }
  {
    const r = await quiet(() => stopElsewhere(ctx, "kimi-9", { ...world().deps, peer: async () => { throw new Error("hub HTTP 502"); } }));
    assert.match(r.value.error, /could not read the bus to find where it runs \(hub HTTP 502\); nothing was stopped/);
    assert.match((await quiet(() => stopElsewhere(ctx, "kimi;rm -rf /", world().deps))).value.error, /not a seat name/);
    ok("an unreadable roster or an unsafe seat name stops nothing and says why");
  }
  {
    const hereCtx = { ...ctx, env: { ...ctx.env, [DOWN_HERE_ENV]: "1" } };
    let asked = false;
    const { value, lines } = await quiet(() => down(hereCtx, ["kimi-9"], adapters, {
      processes: () => [], unregister: async () => { throw new Error("must not unregister"); },
      removeWorktree: async () => ({ status: "missing" }), elsewhere: async () => { asked = true; return null; },
    }));
    assert.equal(value, 1);
    assert.equal(asked, false, "the remote side never routes onward");
    assert.match(lines.at(-1), /kimi-9 is not running on this machine; nothing was stopped/);
    ok("the remote side of a stop refuses a seat it does not run, without deleting its row");
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log(`${passed} passed`);
