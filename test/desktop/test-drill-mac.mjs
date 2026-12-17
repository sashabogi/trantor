import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { answered, atBottom, browser, browserFrames, chat, CHECKS, restored, terminal, windowFixture } from "../../bin/drill-mac-checks.mjs";
import { candidateInfo, runReported } from "../../bin/drill-mac-report.mjs";
import { privateEnv, scratch } from "../../bin/drill-mac.mjs";

const screen = { x: 0, y: 0, width: 1440, height: 900, scale: 2 };
const window = { x: 32, y: 56, width: 1024, height: 680 };
const page = { x: 300, y: 200, width: 400, height: 500 };
const frames = { window, webviews: [window], fullscreen: false, displays: [screen] };

test("private home owns app support, CLI config and the private herdr socket", () => {
  const home = scratch();
  try {
    const env = privateEnv(home, { HOME: "/live", HERDR_SOCKET_PATH: "/live/socket", CLAUDE_CONFIG_DIR: "/live/settings" });
    assert.equal(env.HOME, home);
    assert.equal(env.CFFIXED_USER_HOME, home);
    assert.equal(env.CLAUDE_CONFIG_DIR, join(home, ".claude"));
    assert.equal(env.HERDR_SOCKET_PATH, join(home, ".config/herdr/herdr.sock"));
    assert.ok(Buffer.byteLength(env.HERDR_SOCKET_PATH) < 104);
  } finally { rmSync(home, { recursive: true }); }
});

test("restore requires a complete visible window and evidence of processing the temporary state", () => {
  const saved = windowFixture(screen, false);
  assert.equal(saved.main.width, window.width * 2);
  assert.ok(saved.main.prev_x > screen.width * 2);
  assert.equal(restored(frames, saved, { main: { prev_x: 64 } }).screen, screen);
  assert.throws(() => restored(frames, saved, saved), /invalid restore/);
  assert.throws(() => restored({ ...frames, window: { ...window, width: 800 } }, saved, {}), /saved window size/);
  const missing = windowFixture(screen, true);
  assert.equal(missing.main.fullscreen, true);
  assert.equal(restored(frames, missing, {}).screen, screen);
  assert.throws(() => restored({ ...frames, fullscreen: true }, missing, {}), /fullscreen/);
  const sliver = { ...window, x: 1439 };
  assert.throws(() => restored({ ...frames, window: sliver }, missing, {}), /off display/);
  const left = { ...screen, x: -1440 };
  assert.equal(restored({ ...frames, displays: [left, screen], window: { ...window, x: -1200 } }, saved, {}).screen, left);
});

test("a stale native page fails even if only one pixel still intersects", () => {
  assert.throws(() => browserFrames(frames, true), /native page/);
  assert.throws(() => browserFrames({ ...frames, webviews: [] }, false), /shell/);
  const leaked = { ...page, x: 1055 };
  assert.throws(() => browserFrames({ ...frames, webviews: [window, leaked] }, false), /after close/);
  assert.throws(() => browserFrames({ ...frames, webviews: [window, leaked] }, true), /native page/);
  assert.deepEqual(browserFrames({ ...frames, webviews: [window, { ...page, x: -500 }] }, false), [window]);
});

for (const mode of ["Wide", "Side"]) {
  test(`${mode} browser is visible before closing and gone after settling`, async () => {
    let open = false;
    const clicks = [];
    const url = "http://127.0.0.1:1234/health";
    const result = await browser({
      url, frames: () => open ? { ...frames, webviews: [page, window] } : frames,
      async app(op, args) {
        if (op === "app_click") clicks.push(args.name);
        if (args.name === "Close browser") open = false;
        if (op === "open") { open = true; return { url, loading: false }; }
        return {};
      },
    }, mode);
    assert.deepEqual(clicks, [`${mode} browser`, "Close browser"]);
    assert.deepEqual(result.before, [window, page]);
    assert.deepEqual(result.after, [window]);
  });
}

test("terminal inherits a nonzero offset before attachment and checks the rendered scrollbar", async () => {
  assert.equal(atBottom({ offset_from_bottom: 1, max_offset_from_bottom: 500 }), false);
  assert.equal(atBottom({ offset_from_bottom: 0, max_offset_from_bottom: 0 }), false);
  let opened = false;
  let verified = false;
  const result = await terminal({
    marker: "abc", readPane: () => "NEWEST-abc", pane(op) { assert.equal(op, "run"); },
    scroll(offset) {
      assert.equal(opened, offset === undefined);
      return { offset_from_bottom: offset ?? 0, max_offset_from_bottom: 500 };
    },
    async app(op, args) {
      if (op === "app_click") opened = args.name === "Terminal";
      if (args.selector?.includes("Terminal scrollback")) verified = args.selector.includes('[aria-valuenow="500"]');
      return {};
    },
  });
  assert.equal(result.old.offset_from_bottom, 100);
  assert.ok(verified);
});

const ask = { type: "tool_use", name: "AskUserQuestion", id: "ask1",
  input: { questions: [{ question: "Color abc?", options: [{ label: "Red" }, { label: "Blue-abc" }] }] } };
const reply = { type: "tool_result", tool_use_id: "ask1", content: "User answered Blue-abc" };
const transcript = result => [
  { type: "assistant", message: { content: [ask] } }, { type: "user", message: { content: [result] } },
].map(row => JSON.stringify(row)).join("\n");

test("prompt echoes, errors and unrelated tool results cannot establish delivery", () => {
  for (const result of [{ ...reply, type: "text" }, { ...reply, is_error: true },
    { ...reply, tool_use_id: "other" }, { ...reply, content: "Red" }]) {
    assert.equal(answered(transcript(result), "abc", "Blue-abc"), false);
  }
});

test("only a matching Claude tool result after a Chat click proves the answer", async () => {
  const actions = [];
  const evidence = await chat({
    marker: "abc", startClaude: () => "fresh", readPane: () => "2. Blue-abc\nenter to select",
    prompt(text) { assert.match(text, /AskUserQuestion/); },
    async app(op, args) {
      if (op === "app_click") actions.push(args.name);
      return { text: "Blue-abc" };
    },
    transcript(id) {
      assert.equal(id, "fresh");
      assert.deepEqual(actions, ["Chat", "Blue-abc"]);
      return transcript(reply);
    },
  });
  assert.equal(evidence.pick, "Blue-abc");
});

const sha = "a".repeat(40);
const identity = { version: "2.0.1", sha, binarySha256: "c".repeat(64) };
const allPass = (_binary, record) => {
  for (const name of CHECKS) record(name, { status: "pass", evidence: { observed: true } });
};
function reportFixture(t) {
  const dir = scratch();
  t.after(() => rmSync(dir, { recursive: true }));
  return { output: join(dir, "report.json"), app: join(dir, "Trantor.app"), identify: () => identity, exercise: allPass };
}

test("candidate identity comes from the bundle and executable, never from the runner's HEAD", t => {
  const { app } = reportFixture(t);
  writeFileSync(app, "candidate");
  const plist = { CFBundleShortVersionString: "2.0.1", CFBundleIdentifier: "com.trantor.desktop", CFBundleExecutable: "Trantor" };
  const legacy = candidateInfo(app, plist);
  assert.equal(legacy.sha, null);
  assert.equal(candidateInfo(app, { ...plist, TrantorGitSHA: sha }).sha, sha);
  assert.equal(candidateInfo(app, { ...plist, TrantorGitSHA: "abc" }).sha, null);
  writeFileSync(app, "replaced");
  assert.notEqual(legacy.binarySha256, candidateInfo(app, plist).binarySha256);
});

test("JSON records every verdict and invalidates green proof before the next attempt", async t => {
  const opts = reportFixture(t);
  const read = () => JSON.parse(readFileSync(opts.output, "utf8"));
  assert.deepEqual(await runReported(opts), read());
  assert.equal(read().sha, sha);
  assert.equal(read().version, identity.version);
  assert.ok(read().completedAt >= read().startedAt);
  const failed = await runReported({ ...opts, exercise(binary, record) {
    assert.equal(binary, join(opts.app, "Contents/MacOS/Trantor"));
    assert.equal(read().completedAt, null);
    record("terminal", { status: "fail", reason: "stale offset" });
    throw new Error("interrupted");
  } });
  assert.deepEqual(failed, read());
  assert.equal(failed.completedAt, null);
  assert.equal(failed.checks.terminal.reason, "stale offset");
  assert.ok(CHECKS.every(name => failed.checks[name].status === "fail"));
});

test("candidate replacement and an unstamped app cannot yield release proof", async t => {
  const opts = reportFixture(t);
  let calls = 0;
  const report = await runReported({ ...opts, identify: () => ({ ...identity, binarySha256: String(++calls) }) });
  assert.match(report.error, /changed/);
  assert.equal(report.completedAt, null);
  const unstamped = await runReported({ ...opts, identify: () => ({ ...identity, sha: null }) });
  assert.match(unstamped.error, /candidate:mac/);
  assert.equal(unstamped.completedAt, null);
});
