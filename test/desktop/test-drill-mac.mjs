import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { answered, atBottom, browser, browserFrames, chat, CHECKS, restored, terminal, TERMINAL_FACE, visibleGlyphs, windowFixture } from "../../bin/drill-mac-checks.mjs";
import { candidateInfo, runReported } from "../../bin/drill-mac-report.mjs";
import { blockers, buildMac } from "../../bin/release-mac.mjs";
import { startDrillHub, stopChild } from "../../bin/drill-seams.mjs";
import { sfetch } from "../../lib/signed-fetch.mjs";
import { claudeSettings, configureDrillProject, paneEnv, privateEnv, scratch } from "../../bin/drill-mac.mjs";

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
    assert.equal(env.HERDR_SOCKET_PATH, join(home, "h"));
    assert.ok(Buffer.byteLength(env.HERDR_SOCKET_PATH + "-client.sock") < 104);
  } finally { rmSync(home, { recursive: true }); }
});

test("private drill selects Orchestrator layout with click-only actions", async t => {
  const home = scratch();
  const bus = join(home, "b");
  const hub = await startDrillHub(home, bus, "enforce");
  t.after(async () => {
    await stopChild(hub.child);
    rmSync(home, { recursive: true, force: true });
  });
  await configureDrillProject(hub, bus);
  const owner = JSON.parse(readFileSync(join(bus, "keys", "drill-owner.json"), "utf8"));
  const response = await sfetch(hub.url + "/projects/drill-desktop/git-policy", {}, owner);
  const policy = await response.json();
  assert.equal(policy.mode, "orchestrator");
  assert.deepEqual(policy.effective, { land: "click", push: "click", integrate: "click" });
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
  let dismissed = false;
  let active = false;
  const sizes = [];
  const faces = [];
  const grids = [];
  const menu = [];
  const glyphReads = [];
  let output = "NEWEST-abc";
  const result = await terminal({
    marker: "abc", readPane: () => output,
    pane(op, command) {
      assert.equal(op, "run");
      if (command.includes("stty size")) {
        const tag = command.match(/GRID-abc-\w+/)[0];
        output = command + "\n" + tag + (sizes.length === 1 ? "-18 97" : "-26 151");
      }
    },
    scroll(offset) {
      assert.equal(opened, offset === undefined);
      return { offset_from_bottom: offset ?? 0, max_offset_from_bottom: 500 };
    },
    async app(op, args) {
      // "Terminal" by name also matches a tab; the drill must click the Session view face.
      if (op === "app_key" && args.chord === "Escape") dismissed = true;
      if (args.selector?.includes(":not([inert] *)")) active = dismissed;
      if (op === "app_window") sizes.push(args.size);
      if (args.selector?.includes("data-terminal-glyphs")) glyphReads.push(menu.length);
      if (op === "app_click" && (args.name === "Redraw terminal" || args.selector?.includes("More actions for"))) menu.push(args.name ?? "menu");
      else if (op === "app_click") {
        opened = active && args.selector === TERMINAL_FACE && !args.name;
        faces.push(opened ? "terminal" : "chat");
      }
      if (args.selector?.includes("data-terminal-cols")) {
        assert.ok(opened);
        assert.match(args.selector, /data-layout="orchestrator"/);
        grids.push(args.selector.match(/data-terminal-cols="(\d+)".*data-terminal-rows="(\d+)"/).slice(1));
      }
      if (args.selector?.includes("Terminal scrollback")) verified = args.selector.includes('[aria-valuenow="500"]');
      return {};
    },
  });
  assert.equal(result.old.offset_from_bottom, 100);
  assert.ok(verified);
  assert.deepEqual(faces, ["terminal", "chat", "terminal"]);
  assert.deepEqual(sizes, ["1040x700", "1420x860", "restore"]);
  assert.deepEqual(grids, [["97", "18"], ["151", "26"], ["151", "26"]]);
  assert.deepEqual(result.widths, { narrow: 97, wide: 151, revealed: 151 });
  assert.deepEqual(menu, ["menu", "Redraw terminal"]);
  assert.deepEqual(glyphReads, [0, 2], "letters are read back before and after the redraw");
});

test("letters that are not visible fail the terminal drill by name", async t => {
  t.mock.timers.enable({ apis: ["Date"] });
  await assert.rejects(visibleGlyphs(async (op, { selector }) => {
    assert.equal(op, "app_read");
    assert.match(selector, /:not\(\[data-terminal-repaired\]\)/);
    t.mock.timers.tick(20_000);
    throw new Error("no element");
  }), /letters visible after Chat \(no element\)/);
});

test("a stuck PTY or stale xterm fails the terminal drill and restores the window", async () => {
  for (const stale of ["pty", "xterm"]) {
    let restored = false;
    const drill = terminal({
      marker: "abc", pane() {},
      readPane: () => "NEWEST-abc\nGRID-abc-narrow-18 97\nGRID-abc-wide-25 97",
      scroll: offset => ({ offset_from_bottom: offset ?? 0, max_offset_from_bottom: 500 }),
      async app(op, args) {
        if (op === "app_window" && args.size === "restore") restored = true;
        if (stale === "xterm" && args.selector?.includes("data-terminal-cols")) throw new Error("wrong grid");
        return {};
      },
    });
    await assert.rejects(drill, stale === "pty" ? /PTY did not widen/ : /wrong grid/);
    assert.ok(restored);
  }
});

test("terminal face selector targets the second Session view button", () => {
  assert.match(TERMINAL_FACE, /\[aria-label="Session view"\]/);
  assert.match(TERMINAL_FACE, /button:nth-of-type\(2\)$/);
});

test("only the private pane inherits Claude access, preferring explicit OAuth over Keychain", () => {
  const env = Object.freeze({ HOME: "/private" });
  let calls = 0;
  const lookup = () => {
    calls++;
    return JSON.stringify({ claudeAiOauth: { accessToken: "access", refreshToken: "refresh" } });
  };
  assert.deepEqual(paneEnv(env, { CLAUDE_CODE_OAUTH_TOKEN: "explicit" }, lookup), { ...env, CLAUDE_CODE_OAUTH_TOKEN: "explicit" });
  assert.equal(paneEnv(env, { TRANTOR_NO_KEYCHAIN: "1" }, lookup), env);
  assert.equal(calls, 0);
  assert.deepEqual(paneEnv(env, {}, lookup), { ...env, CLAUDE_CODE_OAUTH_TOKEN: "access" });
  assert.equal(calls, 1);
  assert.equal(paneEnv(env, {}, () => "malformed"), env);
  assert.equal(paneEnv(env, {}, () => { throw new Error("private bytes"); }), env);
});

test("Claude onboarding is marked done where CLAUDE_CONFIG_DIR points, so no theme picker blocks the chat drill", () => {
  const home = scratch();
  try {
    const env = privateEnv(home, { HOME: "/live" });
    claudeSettings(env.HOME, "/p/drill-desktop");
    for (const path of [join(home, ".claude.json"), join(env.CLAUDE_CONFIG_DIR, ".claude.json")]) {
      const state = JSON.parse(readFileSync(path, "utf8"));
      assert.equal(state.hasCompletedOnboarding, true, path);
      assert.ok(state.theme, path);
      assert.equal(state.projects["/p/drill-desktop"].hasTrustDialogAccepted, true, path);
    }
  } finally { rmSync(home, { recursive: true, force: true }); }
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
  let observations = 0;
  const evidence = await chat({
    marker: "abc", startClaude: () => "fresh", readPane: () => "2. Blue-abc\nenter to select",
    prompt(text) { assert.match(text, /AskUserQuestion/); },
    async app(op, args) {
      if (args.selector === "[data-whats-new]") throw new Error("no release notes");
      if (args.selector?.includes("ask-card")) {
        observations++;
        if (observations === 2) throw new Error("picker remounted");
      }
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
  assert.equal(observations, 4);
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

const now = 20_000_000;
const green = () => ({
  schema: 1, ...identity, startedAt: now - 10000, completedAt: now - 1000,
  checks: Object.fromEntries(CHECKS.map(name => [name, { status: "pass", evidence: {} }])),
});

test("only a fresh complete report for exactly this source and version passes", () => {
  const inspect = changes => blockers({ ...green(), ...changes }, identity, now);
  assert.deepEqual(inspect({}), []);
  for (const bad of [
    { version: "2.0.2" }, { sha: "b".repeat(40) }, { sha: sha.slice(0, 7) }, { sha: null },
    { schema: 0 }, { startedAt: null }, { completedAt: now + 1 }, { completedAt: String(now) },
    { completedAt: null }, { startedAt: now }, { error: "interrupted" },
    { startedAt: 1, completedAt: now - 7200000 }, { checks: {} }, { checks: [] }, { checks: null },
  ]) assert.ok(inspect(bad).length, JSON.stringify(bad));
  assert.deepEqual(inspect({ startedAt: 1, completedAt: now - 7199999 }), []);
  for (const name of CHECKS) {
    const { checks } = green();
    delete checks[name];
    assert.match(inspect({ checks }).join(), new RegExp(name));
    checks[name] = { status: "skip" };
    assert.match(inspect({ checks }).join(), new RegExp(name));
  }
  assert.match(inspect({ checks: { ...green().checks, extra: { status: "fail" } } }).join(), /extra/);
});

function releaseFixture(t) {
  const root = scratch();
  t.after(() => rmSync(root, { recursive: true }));
  const calls = [];
  const messages = [];
  const env = { APPLE_SIGNING_IDENTITY: "test-signing-identity" };
  const options = {
    root, env, now, candidate: identity, log: msg => messages.push(msg),
    build(cmd, args, opts) { calls.push({ cmd, args, opts }); return { status: 0 }; },
  };
  const out = join(root, ".agent-bus-out");
  const save = report => writeFileSync(join(out, "drill-mac.json"), JSON.stringify(report));
  const run = (mode = "release") => buildMac(mode, [], options);
  return { calls, env, messages, out, save, run };
}

test("a failed real-app check reaches release:mac by name before Tauri can start", t => {
  const { run, calls, out, save, env } = releaseFixture(t);
  assert.throws(() => run(), /missing macOS drill report/);
  writeFileSync(join(out, "drill-mac.json"), "{");
  assert.throws(() => run(), /unreadable/);
  for (const name of CHECKS) {
    const report = green();
    report.checks[name] = { status: "fail", reason: "regression" };
    save(report);
    assert.throws(() => run(), new RegExp(`${name} — regression`));
  }
  env.TRANTOR_MAC_DRILL_OVERRIDE = "yes";
  assert.throws(() => run(), /refused/);
  save(green());
  delete env.APPLE_SIGNING_IDENTITY;
  assert.throws(() => run(), /APPLE_SIGNING_IDENTITY/);
  assert.equal(calls.length, 0);
});

test("the candidate and signed release stamp the same SHA before bundling", t => {
  const { run, calls, save } = releaseFixture(t);
  assert.equal(run("candidate"), 0);
  save(green());
  assert.equal(run(), 0);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].args.slice(0, 3), ["build", "--bundles", "app"]);
  assert.deepEqual(calls[1].args.slice(0, 2), ["build", "--config"]);
  for (const { cmd, args, opts } of calls) {
    assert.equal(cmd, "tauri");
    const { infoPlist } = JSON.parse(args.at(-1)).bundle.macOS;
    assert.ok(readFileSync(infoPlist, "utf8").includes(`<key>TrantorGitSHA</key><string>${sha}</string>`));
    assert.ok(readFileSync(infoPlist, "utf8").includes("<key>NSAllowsArbitraryLoadsInWebContent</key><true/>"), "the Browser can open http pages on named local addresses");
    assert.equal(opts.env.APPLE_SIGNING_IDENTITY, "test-signing-identity");
  }
});

test("both builds declare the microphone and camera and sign with those entitlements only (#17761)", t => {
  const { run, calls, save } = releaseFixture(t);
  run("candidate");
  save(green());
  run();
  assert.equal(calls.length, 2);
  for (const { args } of calls) {
    const { macOS } = JSON.parse(args.at(-1)).bundle;
    const info = readFileSync(macOS.infoPlist, "utf8");
    for (const key of ["NSMicrophoneUsageDescription", "NSCameraUsageDescription"]) assert.match(info, new RegExp(`<key>${key}</key><string>[^<]+</string>`));
    // the build's own config is merged over tauri.conf.json, so it must not name another file
    assert.ok(!("entitlements" in macOS));
  }
  const tauri = join(import.meta.dirname, "../../desktop/src-tauri");
  const { bundle } = JSON.parse(readFileSync(join(tauri, "tauri.conf.json"), "utf8"));
  const file = readFileSync(join(tauri, bundle.macOS.entitlements), "utf8");
  assert.deepEqual([...file.matchAll(/<key>([^<]+)<\/key>\s*<true\/>/g)].map(m => m[1]),
    ["com.apple.security.device.audio-input", "com.apple.security.device.camera"]);
  assert.equal(file.match(/<key>/g).length, 2);
});

test("emergency override records the bypassed failures in stderr and the audit file", t => {
  const { run, env, calls, messages, out } = releaseFixture(t);
  env.TRANTOR_MAC_DRILL_OVERRIDE = "1";
  assert.equal(run(), 0);
  assert.equal(calls.length, 1);
  assert.match(messages[0], /TRANTOR_MAC_DRILL_OVERRIDE=1/);
  const event = JSON.parse(readFileSync(join(out, "mac-drill-overrides.jsonl"), "utf8"));
  assert.equal(event.sha, sha);
  assert.match(event.bypassed[0], /missing macOS drill report/);
});
