// #17823: stopping the last seat closes its herdr workspace; the next start must not trust the old record.
import "../isolate-bus.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { createHerdrAdapter, spawnHerdr } from "../../bin/crew/herdr.mjs";
import { prune } from "../../bin/crew/state.mjs";
import { assertHerdrIsolated, writeStubHerdr } from "../lib/herdr-stub.mjs";

const project = "gone-ws";

function fixture(t, { rows, live = "", panes = "", broken = false }) {
  const root = mkdtempSync(join(tmpdir(), "tt-gone-ws-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, "bin"), log = join(root, "herdr.log"), statePath = join(root, "crew-windows.txt");
  const stub = writeStubHerdr(bin);
  if (broken) writeFileSync(stub, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  mkdirSync(join(root, "proj"));
  writeFileSync(statePath, rows.map(row => `${row.join("\t")}\n`).join(""));
  const env = { HOME: root, AGENT_BUS_DIR: root, PATH: `${bin}${delimiter}${process.env.PATH}`, HERDR_SOCKET_PATH: join(root, "none.sock"),
    HERDR_STUB_LOG: log, HERDR_LIVE_WS: live, HERDR_LIVE_PANES: panes };
  assertHerdrIsolated(env, "gone workspace");
  const ctx = { dry: false, project, dir: join(root, "proj"), home: root, statePath, have: { herdr: true }, env };
  const read = path => { try { return readFileSync(path, "utf8"); } catch { return ""; } };
  return { ctx, state: () => read(statePath), calls: () => read(log) };
}
const adapters = ctx => ({ herdr: createHerdrAdapter(ctx), cmux: { liveWorkspaces: () => ({ proven: false }) } });
const start = ctx => spawnHerdr(ctx, ["codex"], agent => ({ agent, model: "" }), () => {});

test("a seat starts in a new workspace when the recorded one is closed", t => {
  const { ctx, state, calls } = fixture(t, { rows: [[project, "herdrws", "__ws__", "w1"]] });
  start(ctx);
  assert.match(calls(), /workspace create/);
  assert.match(state(), /herdrws\t__ws__\tWS-1\n/);
  assert.match(state(), /herdr\tcodex\tP-1/);
  assert.doesNotMatch(state(), /\tw1\n/);
});

test("a closed workspace is forgotten while another project's workspace is open", t => {
  const other = '{"workspace_id":"w9","label":"trantor:other"}';
  const { ctx, state, calls } = fixture(t, { live: other, rows: [
    [project, "herdrws", "__ws__", "w1"], ["other", "herdrws", "__ws__", "w9"]] });
  start(ctx);
  assert.doesNotMatch(state(), /\tw1\n/);
  assert.match(state(), /other\therdrws\t__ws__\tw9\n/);
  assert.doesNotMatch(calls(), /workspace close/);
});

test("prune drops the row of a workspace herdr no longer lists", t => {
  const { ctx, state } = fixture(t, { rows: [[project, "herdrws", "__ws__", "w1"]] });
  prune(ctx, adapters(ctx));
  assert.equal(state(), "");
});

test("a herdr that does not answer proves nothing: the row stays", t => {
  const { ctx, state } = fixture(t, { broken: true, rows: [[project, "herdrws", "__ws__", "w1"]] });
  prune(ctx, adapters(ctx));
  assert.match(state(), /\tw1\n/);
});

test("a workspace that is open but has no pane is still an error, not a second workspace", t => {
  const { ctx, state } = fixture(t, { live: '{"workspace_id":"w1","label":"trantor:gone-ws"}', rows: [[project, "herdrws", "__ws__", "w1"]] });
  assert.throws(() => start(ctx), /no live pane/);
  assert.match(state(), /\tw1\n/);
});
