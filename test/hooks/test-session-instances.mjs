import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { recordSessionInstance, sameSessionInstances, processFamily } from "../../lib/session-instances.mjs";

function fixture(t) {
  mkdirSync(".agent-bus-out", { recursive: true });
  const directory = mkdtempSync(".agent-bus-out/instances-");
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const processes = new Map([
    [10, { ppid: 1, start: "old CC" }], [11, { ppid: 10, start: "old MCP" }],
    [20, { ppid: 1, start: "new CC" }], [21, { ppid: 20, start: "new MCP" }],
    [22, { ppid: 20, start: "hook shell" }], [23, { ppid: 22, start: "hook" }],
    [24, { ppid: 20, start: "another MCP" }],
  ]);
  const options = { directory, inspect: pid => processes.get(pid) };
  const record = (pid, id, session = "orch:demo") => recordSessionInstance(session, id, { ...options, pid });
  const read = (pid = 23) => sameSessionInstances("orch:demo", { ...options, pid });
  return { processes, record, read, directory };
}

test("direct hooks and shell-wrapped hooks find same-session MCPs, never older twins or other projects", t => {
  const { record, read } = fixture(t);
  record(11, "old-mcp");
  const cleanup = record(21, "new-mcp");
  record(24, "other-project", "orch:other");
  assert.deepEqual(read(), ["new-mcp"]);
  assert.deepEqual(read(22), ["new-mcp"]);
  record(24, "second-mcp");
  assert.deepEqual(read().sort(), ["new-mcp", "second-mcp"]);
  cleanup();
  assert.deepEqual(read(), ["second-mcp"]);
});

test("dead processes, reused child PIDs and reused parent PIDs do not preserve stale instances", t => {
  const { record, read, processes } = fixture(t);
  record(21, "new-mcp");
  processes.delete(21);
  assert.deepEqual(read(), []);
  processes.set(21, { ppid: 20, start: "reused MCP pid" });
  assert.deepEqual(read(), []);
  processes.set(21, { ppid: 20, start: "new MCP" });
  processes.set(20, { ppid: 1, start: "reused CC pid" });
  assert.deepEqual(read(), []);
});

test("real process inspection and record cleanup work on this platform", t => {
  const { directory } = fixture(t);
  assert.equal(processFamily(process.pid).ppid, process.ppid);
  const cleanup = recordSessionInstance("orch:demo", "real-mcp", { directory });
  try { assert.deepEqual(sameSessionInstances("orch:demo", { directory }), ["real-mcp"]); }
  finally { cleanup(); }
  assert.deepEqual(sameSessionInstances("orch:demo", { directory }), []);
});
