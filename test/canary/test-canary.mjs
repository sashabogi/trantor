#!/usr/bin/env node
// #14655: the feature canary. Registry and probes stay in step, every probe's verdicts are driven
// through a fake ctx, episodes announce once, and --daily posts while a plain run only records.
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { execFile, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { loadRegistry, parseRegistry, validateRegistry, registryHash, attachProbes, acceptanceGate } from "../../lib/canary/registry.mjs";
import { PROBES, runbookReferences } from "../../lib/canary/probes.mjs";
import { runCanary, advanceEpisodes, markDelivered, episodeMessage, canaryPlist, canaryDoctorRows, tally, CANARY_LABEL, probeReport, validateProbeReport, openRegressions, regressionBrief, mergeRecoveries, RECOVERED_WINDOW_MS } from "../../lib/canary/canary.mjs";
import { plistPinnedPaths, launcherPathFindings } from "../../lib/launch-node.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/, "");
let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => { if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ ${name}${extra ? ` — ${extra}` : ""}`); } };
const NOW = 1_800_000_000_000;
const H = 3600e3;
const TMP = mkdtempSync(join(tmpdir(), "canary-"));

// A fake machine: files, mtimes and exec answers are maps, so each probe verdict is chosen by the test.
function fakeCtx(over = {}) {
  const files = over.files || {};
  const mtimes = over.mtimes || {};
  const dirs = over.dirs || {};
  return {
    home: "/h", busDir: "/h/.agent-bus", hub: "http://hub", now: over.now || NOW, platform: "darwin", installedVersion: "1.0.0",
    readText: (p) => (p in files ? files[p] : null),
    exists: (p) => p in files || p in dirs || (over.exists || []).includes(p),
    mtimeMs: (p) => mtimes[p] || 0,
    listDir: (p) => dirs[p] || [],
    pidAlive: (pid) => (over.alive || []).includes(pid),
    exec: over.exec || (() => { const e = new Error("not found"); e.code = "ENOENT"; throw e; }),
    fetchJson: over.fetchJson || (async () => { throw new Error("offline"); }),
    appRead: over.appRead || (async () => ({ text: "" })),
    knownProjects: over.knownProjects || (() => []),
    checkoutFor: over.checkoutFor || ((p) => `/dev/${p}`),
    lastRunTs: over.lastRunTs || 0,
  };
}
const healthy = { ok: true, messages: 10, persist: { ok: true }, duty: { online: true, stuck: 0, queuedEscalations: 0 } };

console.log("\n# registry and probes stay in step");
const rows = loadRegistry();
ok("lib/canary/registry-data.json lists the 9 starting features, the 2 dispatcher rows and the reboot-restore row", rows.length === 12, `got ${rows.length}`);
ok("every registry row has a probe", rows.every((r) => PROBES[r.id]), rows.filter((r) => !PROBES[r.id]).map((r) => r.id).join(","));
ok("every probe has a registry row", Object.keys(PROBES).every((id) => rows.some((r) => r.id === id)));
ok("each row carries a feature name and what it reads", rows.every((r) => r.feature && r.reads));
ok("parser ignores text outside the Registry table", parseRegistry("| `x` | a | b |\n## Registry\n| id | f |\n|---|---|\n| `y` | Y | r | #1 |\n## Next\n| `z` | Z |").map((r) => r.id).join() === "y");

{
  const path = join(TMP, "registry.json");
  const data = JSON.parse(readFileSync(join(ROOT, "lib/canary/registry-data.json"), "utf8"));
  writeFileSync(path, JSON.stringify(data));
  ok("JSON registry preserves the shipped acceptance mappings", registryHash(loadRegistry(path)) === registryHash(rows));
  data[0].required = "yes";
  writeFileSync(path, JSON.stringify(data));
  let rejected = false;
  try { loadRegistry(path); } catch { rejected = true; }
  ok("JSON registry rejects ambiguous required flags", rejected);
  const result = await PROBES["dispatcher-runbook"]({ root: ROOT,
    readText: path => existsSync(path) ? readFileSync(path, "utf8") : null, exists: existsSync });
  ok("the shipped dispatcher reference matches the actual CLI and routes", result.status === "pass", result.detail);
}

console.log("\n# runCanary never reports a guess as a pass");
{
  const run = await runCanary({
    rows: [{ id: "ghost", feature: "G" }, { id: "boom", feature: "B" }, { id: "slow", feature: "S" }, { id: "odd", feature: "O" }, { id: "fine", feature: "F" }],
    probes: { boom: () => { throw new Error("kaput"); }, slow: () => new Promise(() => {}), odd: () => ({ status: "maybe" }), fine: () => ({ status: "pass", detail: "ok" }) },
    ctx: { now: NOW }, timeoutMs: 50,
  });
  const by = Object.fromEntries(run.results.map((r) => [r.id, r]));
  ok("a row with no probe fails and says so", by.ghost.status === "fail" && /no probe/.test(by.ghost.detail));
  ok("a throwing probe fails with its error", by.boom.status === "fail" && /kaput/.test(by.boom.detail));
  ok("a hung probe fails on the timeout", by.slow.status === "fail" && /longer than/.test(by.slow.detail));
  ok("an unknown status fails", by.odd.status === "fail");
  ok("a passing probe passes", by.fine.status === "pass");
  ok("tally counts", JSON.stringify(tally(run.results)) === JSON.stringify({ pass: 1, fail: 4, skip: 0 }));
}

console.log("\n# episodes: announce once, close on pass, skip changes nothing");
{
  const r = (id, status) => ({ id, feature: id.toUpperCase(), status, detail: `${id} ${status}` });
  const day1 = advanceEpisodes({}, { ts: NOW, results: [r("a", "fail"), r("b", "pass"), r("c", "skip")] });
  ok("a new failure opens an episode and is announced", day1.announce.map((x) => x.id).join() === "a" && day1.episodes.a?.since === NOW);
  const day2 = advanceEpisodes(day1.episodes, { ts: NOW + 24 * H, results: [r("a", "fail")] });
  ok("the same failure the next day stays quiet", day2.announce.length === 0 && day2.episodes.a.since === NOW);
  const day3 = advanceEpisodes(day2.episodes, { ts: NOW + 48 * H, results: [r("a", "skip")] });
  ok("a skip neither closes nor reopens", day3.announce.length === 0 && day3.episodes.a && !day3.recovered.length);
  const day4 = advanceEpisodes(day3.episodes, { ts: NOW + 72 * H, results: [r("a", "pass"), r("d", "fail")] });
  ok("a pass closes the episode and reports how long it lasted", !day4.episodes.a && day4.recovered[0]?.since === NOW);
  const msg = episodeMessage(day4, { ts: NOW + 72 * H, results: [r("a", "pass"), r("d", "fail")] });
  ok("the message names the new failure and the recovery", /D \[d\]: d fail/.test(msg) && /back after 3d: A \[a\]/.test(msg), msg);
  ok("the message carries no em or en dashes", !/[–—]/.test(msg));
  ok("nothing newly failed means no message", episodeMessage(day2, { ts: NOW, results: [r("a", "fail")] }) === "");
  const day5 = advanceEpisodes(day4.episodes, { ts: NOW + 96 * H, results: [r("a", "fail")] });
  ok("a failure after a pass is a new episode and is announced again", day5.announce.map((x) => x.id).join() === "a");
}

console.log("\n# duty-turns");
{
  const log = (ts) => JSON.stringify({ ts, turn: 3 }) + "\n" + JSON.stringify({ ts: ts + 1, boot: true }) + "\n";
  const base = { files: { "/h/.agent-bus/duty.pid": "42", "/h/.agent-bus/logs/claude-trantor-duty.jsonl": log(NOW - 2 * H) }, dirs: { "/h/.agent-bus/logs": ["claude-trantor-duty.jsonl", "other.jsonl"] }, alive: [42], fetchJson: async () => healthy };
  ok("a live seat that turned 2h ago passes", (await PROBES["duty-turns"](fakeCtx(base))).status === "pass");
  const stopped = await PROBES["duty-turns"](fakeCtx({ ...base, alive: [] }));
  ok("a stopped duty seat fails (the drill case)", stopped.status === "fail" && /not running/.test(stopped.detail), stopped.detail);
  ok("no duty.pid fails", (await PROBES["duty-turns"](fakeCtx({ ...base, files: {} }))).status === "fail");
  const stale = await PROBES["duty-turns"](fakeCtx({ ...base, files: { ...base.files, "/h/.agent-bus/logs/claude-trantor-duty.jsonl": log(NOW - 50 * H) } }));
  ok("alive but turnless for 2 days fails with the age", stale.status === "fail" && /2d ago/.test(stale.detail), stale.detail);
  const offline = await PROBES["duty-turns"](fakeCtx({ ...base, fetchJson: async () => ({ ...healthy, duty: { online: false } }) }));
  ok("the hub reporting duty offline fails", offline.status === "fail" && /offline/.test(offline.detail));
}

console.log("\n# wake-nudge");
{
  const plist = "/h/Library/LaunchAgents/com.trantor.wake-nudge.plist", cursor = "/h/.agent-bus/wake-nudge-cursor.json";
  ok("installed and polled 1m ago passes", (await PROBES["wake-nudge"](fakeCtx({ exists: [plist], mtimes: { [cursor]: NOW - 60e3 } }))).status === "pass");
  ok("not installed fails", (await PROBES["wake-nudge"](fakeCtx({ mtimes: { [cursor]: NOW } }))).status === "fail");
  ok("installed but stale for 30m fails", (await PROBES["wake-nudge"](fakeCtx({ exists: [plist], mtimes: { [cursor]: NOW - 30 * 60e3 } }))).status === "fail");
  ok("installed but never polled fails", (await PROBES["wake-nudge"](fakeCtx({ exists: [plist] }))).status === "fail");
  ok("off macOS it skips", (await PROBES["wake-nudge"]({ ...fakeCtx(), platform: "linux" })).status === "skip");
}

console.log("\n# bus-delivery");
{
  ok("a healthy hub passes", (await PROBES["bus-delivery"](fakeCtx({ fetchJson: async () => healthy }))).status === "pass");
  ok("an unreachable hub fails", (await PROBES["bus-delivery"](fakeCtx())).status === "fail");
  ok("a persistence fault fails", (await PROBES["bus-delivery"](fakeCtx({ fetchJson: async () => ({ ...healthy, persist: { ok: false, lastError: "disk full" } }) }))).detail.includes("disk full"));
  ok("stuck escalations fail", (await PROBES["bus-delivery"](fakeCtx({ fetchJson: async () => ({ ...healthy, duty: { stuck: 2 } }) }))).status === "fail");
  ok("queued escalations fail", (await PROBES["bus-delivery"](fakeCtx({ fetchJson: async () => ({ ...healthy, duty: { queuedEscalations: 1 } }) }))).status === "fail");
}

console.log("\n# chat-working-state and cc-suggestion-pills");
{
  const agents = (list) => JSON.stringify({ result: { agents: list } });
  const claude = (id, status, pane) => ({ agent: "claude", agent_status: status, pane_id: pane, agent_session: { value: id } });
  const transcripts = { dirs: { "/h/.claude/projects": ["-dev-x"] }, exists: ["/h/.claude/projects/-dev-x/s1.jsonl"] };
  const listing = (list, screens = {}) => (cmd, args) => {
    if (args[0] === "agent") return agents(list);
    if (args[0] === "pane") { if (args[2] in screens) return screens[args[2]]; throw new Error("no pane"); }
    throw new Error("unexpected");
  };
  ok("herdr missing skips", (await PROBES["chat-working-state"](fakeCtx())).status === "skip");
  ok("statuses present and a session resolves passes", (await PROBES["chat-working-state"](fakeCtx({ ...transcripts, exec: listing([claude("s1", "working", "p1"), claude("s2", "idle", "p2")]) }))).status === "pass");
  ok("an agent without agent_status fails", (await PROBES["chat-working-state"](fakeCtx({ ...transcripts, exec: listing([{ agent: "claude", pane_id: "p1" }]) }))).status === "fail");
  ok("no Claude session resolving to a transcript fails", (await PROBES["chat-working-state"](fakeCtx({ exec: listing([claude("zz", "idle", "p1")]) }))).status === "fail");
  ok("garbage from herdr fails", (await PROBES["chat-working-state"](fakeCtx({ exec: () => "not json" }))).status === "fail");

  const screenOk = "header\n❯ \x1b[0m\x1b[2mpush it now\x1b[0m\r\n";
  const screenChanged = "header\n❯ \x1b[2mpush it now\x1b[0m\r\n";
  const shell = "user@host trantor % ";
  ok("an idle pane with the NBSP prompt line passes", (await PROBES["cc-suggestion-pills"](fakeCtx({ exec: listing([claude("s1", "done", "p1")], { p1: screenOk }) }))).status === "pass");
  const changed = await PROBES["cc-suggestion-pills"](fakeCtx({ exec: listing([claude("s1", "idle", "p1")], { p1: screenChanged }) }));
  ok("a Claude prompt without the NBSP anchor fails", changed.status === "fail" && /NBSP/.test(changed.detail), changed.detail);
  ok("an exited Claude pane (a shell) is not a Claude screen: skip", (await PROBES["cc-suggestion-pills"](fakeCtx({ exec: listing([claude("s1", "done", "p1")], { p1: shell }) }))).status === "skip");
  ok("working panes are not read: skip", (await PROBES["cc-suggestion-pills"](fakeCtx({ exec: listing([claude("s1", "working", "p1")], { p1: screenOk }) }))).status === "skip");
}

console.log("\n# release-install");
{
  const fetchFrom = (npm, gh) => async (url) => (url.includes("registry.npmjs.org") ? npm : gh);
  const npm = { version: "1.2.3", dist: { tarball: "https://x/t.tgz" } };
  const gh = [{ tag_name: "v1.2.3", assets: [{ name: "trantor-1.2.3.tgz" }] }, { tag_name: "app-v2.0.0", assets: [{ name: "Trantor_2.0.0_aarch64.dmg" }] }];
  const good = await PROBES["release-install"](fakeCtx({ fetchJson: fetchFrom(npm, gh) }));
  ok("npm latest plus an app release with a DMG passes", good.status === "pass" && /app-v2.0.0/.test(good.detail) && /runs 1.0.0/.test(good.detail), good.detail);
  ok("no DMG on any release fails", (await PROBES["release-install"](fakeCtx({ fetchJson: fetchFrom(npm, [gh[0]]) }))).status === "fail");
  ok("npm latest with no tarball fails", (await PROBES["release-install"](fakeCtx({ fetchJson: fetchFrom({ version: "1" }, gh) }))).status === "fail");
  ok("the registry offline fails", (await PROBES["release-install"](fakeCtx())).status === "fail");
}

console.log("\n# workspace-layouts");
{
  const noApp = Object.assign(new Error("Trantor's desktop app is not open"), { code: "no_app" });
  ok("app closed skips", (await PROBES["workspace-layouts"](fakeCtx({ appRead: async () => { throw noApp; } }))).status === "skip");
  ok("a rendered window passes", (await PROBES["workspace-layouts"](fakeCtx({ appRead: async () => ({ text: "trantor\nWorkspace\nBoard" }) }))).status === "pass");
  ok("an empty window fails", (await PROBES["workspace-layouts"](fakeCtx())).status === "fail");
  ok("an error screen fails", (await PROBES["workspace-layouts"](fakeCtx({ appRead: async () => ({ text: "This terminal failed to render. The rest of the app is fine." }) }))).status === "fail");
  ok("a broken socket fails", (await PROBES["workspace-layouts"](fakeCtx({ appRead: async () => { throw new Error("bad_response"); } }))).status === "fail");
}

console.log("\n# file-actions-no-commit (against real repos)");
{
  const repo = (name, commits) => {
    const dir = join(TMP, name);
    mkdirSync(dir, { recursive: true });
    const git = (...a) => execFileSync("git", ["-C", dir, ...a], { stdio: "ignore", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
    git("init", "-q");
    for (const msg of commits) git("commit", "-q", "--allow-empty", "-m", msg);
    return dir;
  };
  const clean = repo("clean", ["first", "merge seat work: create notes.md in the app"]);
  const dirty = repo("dirty", ["first", "create drill.txt in the app"]);
  const real = { now: Date.now(), exec: (cmd, args) => execFileSync(cmd, args, { encoding: "utf8" }) };
  ok("a checkout with no app file-action commit passes", (await PROBES["file-actions-no-commit"](fakeCtx({ ...real, knownProjects: () => ["clean"], checkoutFor: () => clean }))).status === "pass");
  const hit = await PROBES["file-actions-no-commit"](fakeCtx({ ...real, knownProjects: () => ["dirty"], checkoutFor: () => dirty }));
  ok("a create-in-the-app commit on HEAD fails", hit.status === "fail" && /create drill.txt in the app/.test(hit.detail), hit.detail);
  const reset = repo("reset", ["first", "create drill-14633.txt in the app"]);
  execFileSync("git", ["-C", reset, "reset", "-q", "--soft", "HEAD~1"]);
  const soft = await PROBES["file-actions-no-commit"](fakeCtx({ ...real, knownProjects: () => ["reset"], checkoutFor: () => reset }));
  ok("a file-action commit soft-reset off HEAD (only in the reflog) passes", soft.status === "pass", soft.detail);
  const later = await PROBES["file-actions-no-commit"](fakeCtx({ ...real, lastRunTs: Date.now() + 60e3, knownProjects: () => ["dirty"], checkoutFor: () => dirty }));
  ok("a file-action commit made before the canary's last run passes", later.status === "pass" && /since the last canary run/.test(later.detail), later.detail);
  const fresh = await PROBES["file-actions-no-commit"](fakeCtx({ ...real, lastRunTs: Date.now() - 3600e3, knownProjects: () => ["dirty"], checkoutFor: () => dirty }));
  ok("a file-action commit made after the last run fails, naming its sha", fresh.status === "fail" && /[0-9a-f]{7} create drill.txt in the app/.test(fresh.detail), fresh.detail);
  ok("no checkouts skips", (await PROBES["file-actions-no-commit"](fakeCtx({ knownProjects: () => ["x"], checkoutFor: () => "" }))).status === "skip");
}

console.log("\n# launchers (real paths)");
{
  const dir = join(TMP, "LaunchAgents");
  mkdirSync(dir, { recursive: true });
  const script = join(TMP, "script.mjs");
  writeFileSync(script, "");
  const plist = (prog) => `<plist><dict><key>ProgramArguments</key><array><string>${prog}</string><string>${script}</string></array></dict></plist>`;
  const ctxFor = (files) => ({ ...fakeCtx(), home: TMP.replace(/\/$/, ""), exists: (p) => existsSync(p), listDir: () => Object.keys(files), readText: (p) => files[p.split("/").pop()] ?? null });
  const home = (files) => { const c = ctxFor(files); c.home = join(TMP, "home"); mkdirSync(join(c.home, "Library", "LaunchAgents"), { recursive: true }); return c; };
  ok("existing program paths pass", (await PROBES.launchers(home({ "com.trantor.a.plist": plist(script) }))).status === "pass");
  const gone = await PROBES.launchers(home({ "com.trantor.a.plist": plist("/nope/node") }));
  ok("a missing program path fails", gone.status === "fail" && /missing \/nope\/node/.test(gone.detail), gone.detail);
  const cellar = await PROBES.launchers(home({ "com.trantor.a.plist": plist("/opt/homebrew/Cellar/node/1/bin/node") }));
  ok("a Cellar path fails even if it exists", cellar.status === "fail" && /Cellar/.test(cellar.detail));
  ok("no com.trantor plists skips", (await PROBES.launchers(home({ "com.other.plist": "" }))).status === "skip");
}

console.log("\n# the daily launchd plist");
{
  // #15497: ProgramArguments is ONLY the named launcher, so Login Items shows "trantor-canary".
  const bus = join(TMP, "plist-bus");
  const launcher = join(bus, "launchers", "trantor-canary");
  mkdirSync(join(bus, "launchers"), { recursive: true });
  writeFileSync(launcher, "#!/bin/bash\n", { mode: 0o755 });
  const xml = canaryPlist({ busDir: bus, home: "/h", path: "/opt/homebrew/bin:/usr/bin" });
  ok("labelled com.trantor.canary", xml.includes(`<string>${CANARY_LABEL}</string>`));
  ok("execs the named launcher alone, never /bin/bash", xml.includes(`<key>ProgramArguments</key><array><string>${launcher}</string></array>`) && !xml.includes("/bin/bash"));
  ok("scheduled daily at 09:30, not at load", xml.includes("<key>Hour</key><integer>9</integer>") && xml.includes("<key>Minute</key><integer>30</integer>") && xml.includes("<key>RunAtLoad</key><false/>"));
  ok("carries PATH and AGENT_BUS_DIR for the resolver", xml.includes("<key>PATH</key><string>/opt/homebrew/bin:/usr/bin</string>") && xml.includes(`<key>AGENT_BUS_DIR</key><string>${bus}</string>`));
  ok("the doctor's launcher check finds nothing wrong with it", launcherPathFindings(plistPinnedPaths(xml)).length === 0, JSON.stringify(plistPinnedPaths(xml)));
  if (process.platform === "darwin") {
    const f = join(TMP, "c.plist");
    writeFileSync(f, xml);
    let lint = "";
    try { lint = execFileSync("plutil", ["-lint", f], { encoding: "utf8" }); } catch (e) { lint = String(e.stdout || e.message); }
    ok("plutil accepts it", /OK/.test(lint), lint);
  }
}

console.log("\n# doctor rows");
{
  const res = (status, id = "x") => ({ id, feature: id.toUpperCase(), status, detail: `${id} detail` });
  const rows0 = canaryDoctorRows({ lastRun: null, installed: false, now: NOW });
  ok("never run and not installed warns with the install fix", rows0[0].level === "warn" && /canary install/.test(rows0[0].fix));
  ok("installed with no run yet is a note", canaryDoctorRows({ lastRun: null, installed: true, now: NOW })[0].level === "note");
  const green = canaryDoctorRows({ lastRun: { ts: NOW - 2 * H, results: [res("pass"), res("skip", "y")] }, installed: true, now: NOW });
  ok("a recent all-pass run is one ok row with the age", green.length === 1 && green[0].level === "ok" && /2h ago, 1 pass, 1 skip/.test(green[0].message), JSON.stringify(green));
  const red = canaryDoctorRows({ lastRun: { ts: NOW - H, results: [res("fail", "duty-turns"), res("pass")] }, installed: true, now: NOW });
  ok("a failing feature is a warn row naming it", red.length === 1 && red[0].level === "warn" && /DUTY-TURNS \[duty-turns\] failed 1h ago/.test(red[0].message));
  ok("a stale run warns that the job stopped", canaryDoctorRows({ lastRun: { ts: NOW - 48 * H, results: [res("pass")] }, installed: true, now: NOW }).some((r) => r.level === "warn" && /stopped/.test(r.message)));
  ok("a run that could not post warns", canaryDoctorRows({ lastRun: { ts: NOW, results: [res("fail")], postError: "403" }, installed: true, now: NOW }).some((r) => /could not post its failures: 403/.test(r.message)));

  // #15981: a failure is red only while it is still failing. A later run that passed closes the
  // episode, so the probe drops out of red and shows one quiet recovery line; the line itself
  // expires after a day.
  const recovered = canaryDoctorRows({ lastRun: { ts: NOW - 20 * H, results: [res("fail", "duty-turns")] }, episodes: {}, recovered: [{ id: "duty-turns", feature: "DUTY-TURNS", recoveredAt: NOW - H }], installed: true, now: NOW });
  ok("a failure closed by a later run is not red, it is one quiet recovered line",
    recovered.length === 1 && recovered[0].level === "note" && /DUTY-TURNS \[duty-turns\] recovered 1h ago/.test(recovered[0].message), JSON.stringify(recovered));
  const stillRed = canaryDoctorRows({ lastRun: { ts: NOW - H, results: [res("fail", "duty-turns")] }, episodes: { "duty-turns": { feature: "DUTY-TURNS", since: NOW - 2 * H } }, recovered: [], installed: true, now: NOW });
  ok("a failure whose episode is still open stays red", stillRed.some((r) => r.level === "warn" && /DUTY-TURNS \[duty-turns\] failed 1h ago/.test(r.message)), JSON.stringify(stillRed));
  const expired = canaryDoctorRows({ lastRun: { ts: NOW - H, results: [res("pass")] }, episodes: {}, recovered: [{ id: "duty-turns", feature: "DUTY-TURNS", recoveredAt: NOW - RECOVERED_WINDOW_MS - H }], installed: true, now: NOW });
  ok("a recovery older than a day is no longer shown", expired.every((r) => r.level !== "note") && expired.some((r) => r.level === "ok"), JSON.stringify(expired));

  // #15981: a run by hand refreshes the results but not the daily job's clock, and an alert that never
  // landed stays a warning until a later run delivers it or the probe passes again.
  const byHand = canaryDoctorRows({ lastRun: { ts: NOW - H, dailyTs: NOW - 48 * H, results: [res("pass")] }, installed: true, now: NOW });
  ok("a run by hand does not refresh the daily job's clock", byHand[0]?.level === "warn" && /last daily run 2d ago, the daily job has stopped running/.test(byHand[0].message) && /last run 1h ago, 1 pass, 0 skip/.test(byHand.at(-1).message), JSON.stringify(byHand));
  const firstByHand = canaryDoctorRows({ lastRun: { ts: NOW - H, dailyTs: 0, results: [res("pass")] }, installed: true, now: NOW });
  ok("runs by hand before the daily job's first run are a note, not a stopped job", firstByHand.length === 2 && firstByHand[0].level === "note" && /has not run yet/.test(firstByHand[0].message), JSON.stringify(firstByHand));
  const pending = canaryDoctorRows({ lastRun: { ts: NOW - H, dailyTs: NOW - 2 * H, results: [res("fail", "duty-turns")] }, episodes: { "duty-turns": { feature: "DUTY-TURNS", since: NOW - 2 * H, delivered: false } }, installed: true, now: NOW });
  ok("an open episode whose alert never landed stays red after a run that posted nothing",
    pending.filter((r) => r.level === "warn").length === 2 && pending.some((r) => /alert for 1 failing feature never landed: it was not posted/.test(r.message)) && pending.some((r) => /DUTY-TURNS \[duty-turns\] failed 1h ago/.test(r.message)), JSON.stringify(pending));
  ok("two undelivered alerts are counted", /alert for 2 failing features never landed: HTTP 500/.test(canaryDoctorRows({ lastRun: { ts: NOW - H, results: [res("fail", "a"), res("fail", "b")] }, episodes: { a: { delivered: false, deliveryError: "HTTP 500" }, b: { delivered: false, deliveryError: "timeout" } }, installed: true, now: NOW }).find((r) => /never landed/.test(r.message))?.message || ""));
  const closed = canaryDoctorRows({ lastRun: { ts: NOW - H, dailyTs: NOW - 6 * H, results: [res("pass"), res("pass", "y")] }, episodes: {}, recovered: [{ id: "duty-turns", feature: "DUTY-TURNS", recoveredAt: NOW - H }], installed: true, now: NOW });
  ok("a passing run after an undelivered failure leaves no warn row", closed.every((r) => r.level !== "warn") && closed.some((r) => r.level === "ok"), JSON.stringify(closed));

  const merged = mergeRecoveries(
    [{ id: "a", feature: "A", recoveredAt: NOW - 2 * H }, { id: "stale", feature: "S", recoveredAt: NOW - RECOVERED_WINDOW_MS - H }],
    [{ id: "b", feature: "B", recoveredAt: NOW - H }, { id: "a", feature: "A", recoveredAt: NOW }],
    NOW);
  ok("recoveries merge by id, oldest first, and the expired one is dropped",
    merged.map((m) => m.id).join() === "b,a" && merged.find((m) => m.id === "a").recoveredAt === NOW, JSON.stringify(merged));
}

console.log("\n# bin/canary.mjs end to end (fake hub, temp bus)");
{
  const sends = [];
  let status = 200;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      if (req.url.startsWith("/send")) { try { sends.push(JSON.parse(body)); } catch { sends.push({ raw: body }); } }
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: status === 200 }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const hub = `http://127.0.0.1:${server.address().port}`;
  const features = join(TMP, "custom-registry.md");
  writeFileSync(features, "## Registry\n| id | feature | reads | origin |\n|---|---|---|---|\n| `ghost-probe` | A feature with no probe | nothing | #0 |\n");
  const bus = (name) => { const d = join(TMP, name); mkdirSync(d, { recursive: true }); writeFileSync(join(d, "config.json"), JSON.stringify({ ownerIdentity: "canary-owner" })); return d; };
  const runBin = (busDir, extra, registry = features) => new Promise((resolve) => {
    execFile(process.execPath, [join(ROOT, "bin", "canary.mjs"), ...extra], { env: { ...process.env, AGENT_BUS_DIR: busDir, RELAY_URL: hub, TRANTOR_FEATURES_PATH: registry }, encoding: "utf8" },
      (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }));
  });
  const recorded = (busDir, name) => JSON.parse(readFileSync(join(busDir, "canary", name), "utf8"));
  const doctor = (busDir) => canaryDoctorRows({ lastRun: recorded(busDir, "last-run.json"), episodes: recorded(busDir, "episodes.json"), recovered: recorded(busDir, "recovered.json"), installed: true });

  const plainBus = bus("plain");
  const plain = await runBin(plainBus, ["--json"]);
  ok("a plain run exits 1 on a failing feature", plain.code === 1, `${plain.code} ${plain.stderr}`);
  ok("a plain run prints the verdict as JSON", (() => { try { return JSON.parse(plain.stdout).results[0].status === "fail"; } catch { return false; } })(), plain.stdout.slice(0, 200));
  // #15981: every run records for the doctor; only --daily posts.
  const hand = recorded(plainBus, "last-run.json");
  ok("a plain run records its run and the episode, and posts nothing",
    hand.results[0].status === "fail" && hand.posted.length === 0 && !hand.postError && hand.dailyTs === 0
    && recorded(plainBus, "episodes.json")["ghost-probe"]?.delivered === false && !("deliveryError" in recorded(plainBus, "episodes.json")["ghost-probe"]) && sends.length === 0,
    JSON.stringify(hand).slice(0, 200) + JSON.stringify(recorded(plainBus, "episodes.json")));

  const dailyBus = bus("daily");
  const first = await runBin(dailyBus, ["--daily"]);
  ok("--daily exits 0 for launchd even with failures", first.code === 0, first.stderr);
  ok("the first failing day posts to the trantor lane and to the owner (the app notification)",
    sends.length === 2 && sends.every((s) => s.project === "trantor" && s.kind === "canary" && s.from === "canary-owner") && sends.map((s) => s.to).sort().join() === "all,canary-owner",
    JSON.stringify(sends).slice(0, 300));
  ok("the post names the feature", /A feature with no probe \[ghost-probe\]/.test(sends[0]?.text || ""));
  const last = JSON.parse(readFileSync(join(dailyBus, "canary", "last-run.json"), "utf8"));
  ok("the run is recorded for the doctor with what it posted", last.results[0].status === "fail" && last.posted.join() === "ghost-probe");
  await runBin(dailyBus, ["--daily"]);
  ok("the second failing day stays quiet (same episode)", sends.length === 2, `${sends.length} sends`);

  status = 500;
  const refusedBus = bus("refused");
  await runBin(refusedBus, ["--daily"]);
  const refused = JSON.parse(readFileSync(join(refusedBus, "canary", "last-run.json"), "utf8"));
  const episodes = JSON.parse(readFileSync(join(refusedBus, "canary", "episodes.json"), "utf8"));
  ok("a refused post is recorded as postError", /refused/.test(refused.postError || ""), JSON.stringify(refused).slice(0, 200));
  // #14670 (TDD §7.1): a delivery failure stays open until delivered, instead of closing quietly.
  ok("a refused post keeps the episode open, marked undelivered", episodes["ghost-probe"]?.delivered === false && /refused/.test(episodes["ghost-probe"].deliveryError || ""), JSON.stringify(episodes));
  const undelivered = await runBin(refusedBus, ["brief"]);
  ok("the brief shows the regression and that its alert never landed", /^REGRESSION A feature with no probe \[ghost-probe\].*alert not delivered/m.test(undelivered.stdout), undelivered.stdout);
  status = 200;
  const before = sends.length;
  await runBin(refusedBus, ["--daily"]);
  ok("the retry posts once the hub accepts", sends.length === before + 2, `${sends.length - before} new sends`);
  const retried = JSON.parse(readFileSync(join(refusedBus, "canary", "episodes.json"), "utf8"))["ghost-probe"];
  ok("the delivered retry is the same episode, now delivered, two runs long", retried?.delivered === true && retried.failures === 2 && !("deliveryError" in retried), JSON.stringify(retried));
  await runBin(refusedBus, ["--daily"]);
  ok("once delivered, the next failing run stays quiet", sends.length === before + 2);

  // #15981: the daily run announces what a run by hand found.
  const announced = sends.length;
  await runBin(plainBus, ["--daily"]);
  ok("the daily run announces what a run by hand found", sends.length === announced + 2 && recorded(plainBus, "episodes.json")["ghost-probe"]?.delivered === true, `${sends.length - announced} new sends`);

  // #15981: a blip fails probes and the alert cannot post. A passing run by hand closes the episode,
  // records the run and leaves the doctor nothing red; a run by hand that still fails keeps it red.
  const blip = join(TMP, "blip-registry.md");
  writeFileSync(blip, "## Registry\n| id | feature | reads | origin |\n|---|---|---|---|\n| `bus-delivery` | Hub bus | /health | #0 |\n");
  status = 500;
  const blipBus = bus("blip");
  await runBin(blipBus, ["--daily"], blip);
  ok("the blip leaves a failed run whose alert did not land", doctor(blipBus).filter((r) => r.level === "warn").length === 2 && Object.keys(recorded(blipBus, "episodes.json")).join() === "bus-delivery", JSON.stringify(doctor(blipBus)));
  const quiet = sends.length;
  status = 200;
  const passed = await runBin(blipBus, ["--json"], blip);
  ok("a passing run by hand exits 0 and posts nothing", passed.code === 0 && sends.length === quiet, `${passed.code} ${passed.stderr}`);
  ok("it closes the episode and records the run and the recovery for the doctor",
    JSON.stringify(recorded(blipBus, "episodes.json")) === "{}" && recorded(blipBus, "recovered.json").map((r) => r.id).join() === "bus-delivery"
    && !recorded(blipBus, "last-run.json").postError && doctor(blipBus).some((r) => r.level === "ok" && /1 pass, 0 skip/.test(r.message)) && doctor(blipBus).some((r) => r.level === "note" && /Hub bus \[bus-delivery\] recovered/.test(r.message)),
    JSON.stringify(doctor(blipBus)));
  ok("the doctor shows no canary red after the passing run by hand", doctor(blipBus).every((r) => r.level !== "warn"), JSON.stringify(doctor(blipBus)));

  status = 500;
  const stuckBus = bus("stuck");
  await runBin(stuckBus, ["--daily"]);
  status = 200;
  await runBin(stuckBus, ["--json"]);
  ok("a run by hand that still fails keeps the failure and its undelivered alert red",
    doctor(stuckBus).some((r) => /never landed: hub refused/.test(r.message)) && doctor(stuckBus).some((r) => /\[ghost-probe\] failed/.test(r.message)), JSON.stringify(doctor(stuckBus)));
  await runBin(stuckBus, ["--daily"]);
  ok("a later run that posts clears the alert warning, not the failure",
    doctor(stuckBus).filter((r) => r.level === "warn").length === 1 && doctor(stuckBus).some((r) => /\[ghost-probe\] failed/.test(r.message)), JSON.stringify(doctor(stuckBus)));
  server.close();
}

// #14670 (TDD-dispatcher §7.1, D25 registry half): mapped rows, probe attachment by path and hash,
// the acceptance gate, signed probe reports and the open-regressions-first brief.
console.log("\n# registry mappings (B9b)");
const MAPPED = `## Registry
| id | feature | reads | origin | files | probe | host | required for acceptance |
|---|---|---|---|---|---|---|---|
| \`wake\` | Wake | w | #1 | \`bin/wake-nudge.mjs\` | \`wake-nudge\` | mac | yes |
| \`pills\` | Pills | p | #2 | \`desktop/src-tauri/src/cc_suggestion.rs\`, \`desktop/src/v2/chat/\` | \`cc-suggestion-pills\` | mac | yes |
| \`bus\` | Bus | b | #3 | \`hub/routes/messages.mjs\` | \`bus-delivery\` | any | yes |
| \`soft\` | Soft | s | #4 | \`docs/soft.md\` | \`launchers\` | any | no |
| \`old\` | Old four-column row | o | #5 |
`;
{
  const real = loadRegistry();
  const v = validateRegistry(real, PROBES);
  ok("the shipped registry's mappings are valid", v.ok, v.errors.join("; "));
  ok("every shipped feature is mapped to files and required", real.every((r) => r.mapped && r.files.length && r.required));
  ok("every shipped mapped path exists in the repo", real.every((r) => r.files.every((f) => existsSync(join(ROOT, f)))), real.flatMap((r) => r.files).filter((f) => !existsSync(join(ROOT, f))).join(","));

  const rows8 = parseRegistry(MAPPED);
  const by = Object.fromEntries(rows8.map((r) => [r.id, r]));
  ok("a mapped row parses files, probe, host and required", JSON.stringify(by.pills.files) === JSON.stringify(["desktop/src-tauri/src/cc_suggestion.rs", "desktop/src/v2/chat/"]) && by.pills.probeId === "cc-suggestion-pills" && by.pills.host === "mac" && by.pills.required === true);
  ok("required no parses as false", by.soft.required === false && by.soft.mapped);
  ok("an old four-column row stays unmapped and still names its own probe", by.old.mapped === false && by.old.files.length === 0 && by.old.probeId === "old" && by.old.required === false);
  ok("the mapped fixture validates", validateRegistry(rows8.filter((r) => r.mapped), PROBES).ok, validateRegistry(rows8, PROBES).errors.join("; "));

  const bad = (cells) => validateRegistry(parseRegistry(`## Registry\n| \`x\` | X | r | #1 | ${cells} |`), PROBES);
  ok("a glob in Files is malformed", !bad("`lib/*.mjs` | `launchers` | any | yes").ok);
  ok("a parent-directory path is malformed", !bad("`../etc/passwd` | `launchers` | any | yes").ok);
  ok("an absolute path is malformed", !bad("`/etc/hosts` | `launchers` | any | yes").ok);
  ok("prose in Files is never read as a path", !bad("the launcher files | `launchers` | any | yes").ok);
  ok("an empty Files cell on a mapped row is malformed", !bad("- | `launchers` | any | yes").ok);
  ok("a probe missing from PROBES is malformed", /not in lib\/canary\/probes\.mjs/.test(bad("`lib/a.mjs` | `no-such-probe` | any | yes").errors.join()));
  ok("a required value other than yes or no is malformed", !bad("`lib/a.mjs` | `launchers` | any | maybe").ok);
  ok("a duplicate id is malformed", !validateRegistry([...rows8, rows8[0]], PROBES).ok);
  ok("the canary fails a row whose mapped probe id is missing", (await runCanary({ rows: [{ id: "x", probeId: "nope", feature: "X" }], probes: {}, ctx: { now: NOW } })).results[0].status === "fail");
  ok("runCanary runs the mapped probe id, not the row id", (await runCanary({ rows: [{ id: "x", probeId: "p", feature: "X" }], probes: { p: () => ({ status: "pass" }) }, ctx: { now: NOW } })).results[0].status === "pass");

  const h = registryHash(rows8);
  ok("rewording a feature's prose keeps the registry hash", registryHash(parseRegistry(MAPPED.replace("| Wake | w |", "| Wake daemon | reads more |"))) === h);
  ok("changing a mapped path changes the registry hash", registryHash(parseRegistry(MAPPED.replace("bin/wake-nudge.mjs", "bin/wake.mjs"))) !== h);
  ok("flipping required changes the registry hash", registryHash(parseRegistry(MAPPED.replace("| any | no |", "| any | yes |"))) !== h);
  ok("file order inside a row does not change the hash", registryHash(parseRegistry(MAPPED.replace("`desktop/src-tauri/src/cc_suggestion.rs`, `desktop/src/v2/chat/`", "`desktop/src/v2/chat/`, `desktop/src-tauri/src/cc_suggestion.rs`"))) === h);
}

console.log("\n# probes attach by path (B9b)");
{
  const rows8 = parseRegistry(MAPPED);
  const a = attachProbes({ rows: rows8, claims: ["./desktop/src-tauri/src/cc_suggestion.rs"] });
  ok("a feature-mapped file attaches its required probe, host and registry hash", a.ok && a.probeIds.join() === "cc-suggestion-pills" && a.hosts["cc-suggestion-pills"] === "mac" && a.registryHash === registryHash(rows8), JSON.stringify(a));
  ok("a file under a mapped directory prefix attaches", attachProbes({ rows: rows8, claims: ["desktop/src/v2/chat/LatestPill.tsx"] }).features.join() === "pills");
  ok("a claimed tree that contains a mapped file attaches", attachProbes({ rows: rows8, claims: ["hub/"] }).probeIds.join() === "bus-delivery");
  ok("a sibling with a shared name prefix does not attach", attachProbes({ rows: rows8, claims: ["desktop/src/v2/chatter.ts"], noFeatureImpact: { approvedBy: "op", reason: "r" } }).features.length === 0);
  const whole = attachProbes({ rows: rows8, claims: ["."] });
  ok("a whole-repository claim attaches every required probe", whole.probeIds.join() === "bus-delivery,cc-suggestion-pills,wake-nudge" && whole.features.length === 4, JSON.stringify(whole.probeIds));
  ok("a not-required feature is recorded but adds no probe", attachProbes({ rows: rows8, claims: ["docs/soft.md"] }).features.join() === "soft" && attachProbes({ rows: rows8, claims: ["docs/soft.md"] }).probeIds.length === 0);
  const omitted = attachProbes({ rows: rows8, claims: ["hub/routes/messages.mjs"], declaredFeatures: [] });
  ok("omitting the feature on the card still attaches it from the path", omitted.features.join() === "bus" && omitted.probeIds.join() === "bus-delivery");
  ok("declared card.features union with path hits, sorted", attachProbes({ rows: rows8, claims: ["bin/wake-nudge.mjs"], declaredFeatures: ["bus"] }).probeIds.join() === "bus-delivery,wake-nudge");
  ok("an unknown declared feature is a problem", !attachProbes({ rows: rows8, claims: ["bin/wake-nudge.mjs"], declaredFeatures: ["nope"] }).ok);
  const unmapped = attachProbes({ rows: rows8, claims: ["README.md", "bin/wake-nudge.mjs"] });
  ok("an unmapped path without a rationale is refused, never silently omitted", !unmapped.ok && unmapped.unmapped.join() === "README.md" && /no-feature-impact/.test(unmapped.problems.join()));
  ok("a blank rationale does not count", !attachProbes({ rows: rows8, claims: ["README.md"], noFeatureImpact: { approvedBy: " ", reason: "docs" } }).ok);
  const approved = attachProbes({ rows: rows8, claims: ["README.md"], noFeatureImpact: { approvedBy: "operator", reason: "prose only" } });
  ok("an owner-approved no-feature-impact rationale is accepted and kept", approved.ok && approved.noFeatureImpact?.approvedBy === "operator");
}

console.log("\n# acceptance gate (B9b)");
{
  const rows8 = parseRegistry(MAPPED);
  const claims = ["desktop/src-tauri/src/cc_suggestion.rs", "hub/routes/messages.mjs"];
  const spec = attachProbes({ rows: rows8, claims });
  const SHA = "a".repeat(40), OLD = "b".repeat(40);
  const rep = (probeId, result, over = {}) => ({ probeId, host: "mac", artifactSha: SHA, registryHash: spec.registryHash, result, observedAtMs: NOW, evidenceRef: "", ...over });
  const gate = (over = {}) => acceptanceGate({ spec, rows: rows8, claims, diffPaths: claims, artifactSha: SHA, reports: [], ...over });
  ok("both required probes passing on this SHA accepts", gate({ reports: [rep("cc-suggestion-pills", "pass"), rep("bus-delivery", "pass")] }).accept);
  const skipped = gate({ reports: [rep("cc-suggestion-pills", "skip"), rep("bus-delivery", "pass")] });
  ok("a skipped required probe blocks acceptance as pending on its host", !skipped.accept && /cc-suggestion-pills skipped .*verifier job on mac/.test(skipped.pending.join()), JSON.stringify(skipped));
  ok("a missing required probe keeps acceptance pending", !gate({ reports: [rep("bus-delivery", "pass")] }).accept);
  ok("a failed required probe blocks", /failed/.test(gate({ reports: [rep("cc-suggestion-pills", "fail"), rep("bus-delivery", "pass")] }).blocked.join()));
  ok("a pass on an older artifact SHA is not evidence for this one", !gate({ reports: [rep("cc-suggestion-pills", "pass", { artifactSha: OLD }), rep("bus-delivery", "pass")] }).accept);
  ok("a pass under another registry hash is not evidence", !gate({ reports: [rep("cc-suggestion-pills", "pass", { registryHash: "f".repeat(64) }), rep("bus-delivery", "pass")] }).accept);
  const passAll = [rep("cc-suggestion-pills", "pass"), rep("bus-delivery", "pass")];
  const changed = parseRegistry(MAPPED.replace("hub/routes/messages.mjs", "hub/routes/messages.mjs`, `hub/routes/session.mjs"));
  const replan = acceptanceGate({ spec, rows: changed, claims, diffPaths: claims, artifactSha: SHA, reports: passAll });
  ok("a registry change since planning blocks: replan and reverify", !replan.accept && /replan and reverify/.test(replan.blocked.join()), JSON.stringify(replan.blocked));
  const stray = gate({ reports: passAll, diffPaths: [...claims, "bin/wake-nudge.mjs"] });
  ok("a diff path outside the claims blocks", !stray.accept && /unclaimed path bin\/wake-nudge\.mjs/.test(stray.blocked.join()));
  ok("a diff inside a claimed tree is within the claims", acceptanceGate({ spec: attachProbes({ rows: rows8, claims: ["hub/"] }), rows: rows8, claims: ["hub/"], diffPaths: ["hub/routes/messages.mjs"], artifactSha: SHA, reports: [rep("bus-delivery", "pass", { registryHash: registryHash(rows8) })] }).accept);
  ok("a card with no registry hash is blocked", !gate({ spec: { probeIds: [] } }).accept);
}

console.log("\n# probe reports, episodes and the brief (B9b)");
{
  const rows8 = parseRegistry(MAPPED);
  const result = { id: "pills", probeId: "cc-suggestion-pills", host: "mac", feature: "Pills", status: "fail", detail: "no prompt line" };
  const report = probeReport({ registryHash: registryHash(rows8), result, artifactSha: "c".repeat(40), now: NOW });
  ok("a probe report carries exactly the §7.1 fields", JSON.stringify(Object.keys(report).sort()) === JSON.stringify(["artifactSha", "evidenceRef", "host", "observedAtMs", "probeId", "registryHash", "result"]) && report.result === "fail" && report.host === "mac");
  ok("a well-formed report validates", validateProbeReport(report, rows8).ok, validateProbeReport(report, rows8).errors.join());
  ok("an unknown result is refused", !validateProbeReport({ ...report, result: "maybe" }, rows8).ok);
  ok("a probe the registry does not name is refused", !validateProbeReport({ ...report, probeId: "ghost" }, rows8).ok);
  ok("a report without an artifact SHA is refused", !validateProbeReport({ ...report, artifactSha: "" }, rows8).ok);

  const r = (id, status, detail = `${id} ${status}`) => ({ id, feature: id.toUpperCase(), status, detail });
  const d1 = advanceEpisodes({}, { ts: NOW, results: [r("b", "fail")] });
  const d2 = advanceEpisodes(d1.episodes, { ts: NOW + H, results: [r("a", "fail"), r("b", "fail", "b worse")] });
  ok("a repeated failure updates the same episode", d2.episodes.b.since === NOW && d2.episodes.b.failures === 2 && d2.episodes.b.lastFailTs === NOW + H && d2.episodes.b.detail === "b worse" && !d2.announce.some((x) => x.id === "b"));
  const undelivered = markDelivered(d2.episodes, ["a"], false, "HTTP 500");
  const d3 = advanceEpisodes(undelivered, { ts: NOW + 2 * H, results: [r("a", "fail")] });
  ok("an undelivered episode is announced again on the next failing run", d3.announce.map((x) => x.id).join() === "a" && d3.episodes.a.since === NOW + H);
  ok("delivering clears the error", markDelivered(undelivered, ["a"], true).a.delivered === true && !("deliveryError" in markDelivered(undelivered, ["a"], true).a));
  const found = advanceEpisodes({}, { ts: NOW, results: [r("c", "fail")] }, { posts: false });
  ok("a run that posts nothing leaves its new episode's announcement pending for the next run", found.episodes.c.delivered === false && !("deliveryError" in found.episodes.c) && found.announce.length === 1, JSON.stringify(found.episodes));
  ok("open regressions sort by first failure, then id", openRegressions({ z: { since: 5 }, a: { since: 5 }, m: { since: 1 } }).map((e) => e.id).join() === "m,a,z");
  const brief = regressionBrief({ episodes: undelivered, lastRun: { ts: NOW + H, results: [] }, now: NOW + 3 * H });
  ok("the brief lists open regressions oldest first", brief.length === 2 && /^REGRESSION B \[b\] failing 3h, 2 runs: b worse$/.test(brief[0]) && /^REGRESSION A \[a\].*alert not delivered \(HTTP 500\)/.test(brief[1]), brief.join(" | "));
  ok("a fresh daily run with nothing open renders nothing", regressionBrief({ episodes: {}, lastRun: { ts: NOW }, now: NOW + H }).length === 0);
  ok("a daily run older than 36h is an incident", /INCIDENT .*last ran 2d ago/.test(regressionBrief({ episodes: {}, lastRun: { ts: NOW }, now: NOW + 37 * H }).join()));
  ok("no recorded daily run is an incident", /INCIDENT .*no recorded daily run/.test(regressionBrief({ episodes: {}, lastRun: null, now: NOW }).join()));
  ok("a run by hand is no daily run", /INCIDENT .*no recorded daily run/.test(regressionBrief({ episodes: {}, lastRun: { ts: NOW - H, dailyTs: 0 }, now: NOW }).join()));
  ok("the stale-daily incident ignores runs by hand", /INCIDENT .*last ran 2d ago/.test(regressionBrief({ episodes: {}, lastRun: { ts: NOW - H, dailyTs: NOW - 48 * H }, now: NOW }).join()));
  ok("the brief carries no em or en dashes", !/[–—]/.test(brief.join("\n")));
}

console.log("\n# bin/canary.mjs check and attach (B9b)");
{
  const runCli = (argv, env = {}) => new Promise((resolve) => {
    execFile(process.execPath, [join(ROOT, "bin", "canary.mjs"), ...argv], { env: { ...process.env, ...env }, encoding: "utf8" },
      (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }));
  });
  const good = await runCli(["check", "--json"]);
  ok("check passes on the shipped registry and prints its hash", good.code === 0 && JSON.parse(good.stdout).registryHash === registryHash(loadRegistry()), good.stdout.slice(0, 200));
  const badFile = join(TMP, "invalid-registry.md");
  writeFileSync(badFile, "## Registry\n| id | feature | reads | origin | files | probe | host | required |\n|---|---|---|---|---|---|---|---|\n| `launchers` | L | r | #1 | `lib/*.mjs` | `launchers` | mac | yes |\n");
  const badCheck = await runCli(["check"], { TRANTOR_FEATURES_PATH: badFile });
  ok("check exits 1 on a malformed mapping and names it", badCheck.code === 1 && /lib\/\*\.mjs/.test(badCheck.stdout), badCheck.stdout);
  const att = await runCli(["attach", "desktop/src-tauri/src/cc_suggestion.rs", "--json"]);
  ok("attach prints the probe a mapped path requires", att.code === 0 && JSON.parse(att.stdout).probeIds.join() === "cc-suggestion-pills", att.stdout.slice(0, 200));
  const un = await runCli(["attach", "README.md"]);
  ok("attach exits 1 on an unmapped path with no rationale", un.code === 1 && /no-feature-impact/.test(un.stdout));
}

// #14661: install reloads through bootout-wait-bootstrap; a bootstrap launchd refuses is an
// error exit, never a stack or a quiet "installed" with the job unloaded. Darwin-only drill.
console.log("\n# bin/canary.mjs install (stubbed launchctl)");
if (process.platform === "darwin") {
  const home = mkdtempSync(join(TMP, "install-home-"));
  const bus = join(home, ".agent-bus"); mkdirSync(join(bus, "logs"), { recursive: true });
  const stub = mkdtempSync(join(TMP, "install-bin-"));
  const log = join(stub, "calls.jsonl");
  const launchctlExit = join(stub, "exit-code");
  writeFileSync(join(stub, "launchctl"), `#!${process.execPath}
import {appendFileSync, readFileSync, existsSync} from 'node:fs';
appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2))+'\\n');
if (process.argv[2] === 'list') console.log('PID\\tStatus\\tLabel');
process.exit(Number(readFileSync(${JSON.stringify(launchctlExit)}, 'utf8')) || 0);`, { mode: 0o700 });
  const runInstall = () => new Promise((resolve) => {
    execFile(process.execPath, [join(ROOT, "bin", "canary.mjs"), "install"], { env: { ...process.env, HOME: home, AGENT_BUS_DIR: bus, PATH: `${stub}:${process.env.PATH}` } },
      (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }));
  });
  writeFileSync(launchctlExit, "0");
  const good = await runInstall();
  const calls = () => readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  ok("a clean install exits 0 after bootout-then-bootstrap", good.code === 0 && /installed/.test(good.stdout), `${good.code} ${good.stderr}`);
  ok("the reload order is bootout before bootstrap", calls().findIndex((c) => c[0] === "bootout") < calls().findIndex((c) => c[0] === "bootstrap"));
  ok("the plist landed in the temp home", existsSync(join(home, "Library", "LaunchAgents", `${CANARY_LABEL}.plist`)));
  const launcherText = (() => { try { return readFileSync(join(bus, "launchers", "trantor-canary"), "utf8"); } catch { return ""; } })();
  ok("the named launcher runs --daily with node resolved at exec time (#15497, #14646)",
    launcherText.startsWith("#!/bin/bash\n") && launcherText.includes("command -v node") && launcherText.includes("'--daily'") && !/Cellar\/node\/\d/.test(launcherText), launcherText);
  const fresh = readFileSync(log, "utf8").length;
  writeFileSync(launchctlExit, "5");
  const bad = await runInstall();
  ok("a refused bootstrap exits 1 naming the job as NOT loaded", bad.code === 1 && /NOT loaded/.test(bad.stderr), `${bad.code} ${bad.stderr}`);
  ok("the refused bootstrap was retried before failing", readFileSync(log, "utf8").length - fresh > 0 && calls().filter((c) => c[0] === "bootstrap").length >= 3);
}

// #14682 (B13): the dispatcher runbook names only what the tree serves, and the planner's view fails closed.
console.log("\n# dispatcher runbook and fail-closed probes (B13)");
{
  const RB = [
    "Run `trantor capacity --version 1`, then `trantor dispatch preflight`.",
    "Roll back with `POST /dispatcher/policy/rollback`; read `GET /dispatcher/rollout?project=<p>`.",
    "Every `/dispatcher/rollout*` route is owner-only. Migrate with `node bin/migrate-dispatcher.mjs --help`.",
    "Top-ups live at `/dispatch/<attemptId>/top-up`, which carries a placeholder and is not checked.",
  ].join("\n");
  const refs = runbookReferences(RB);
  ok("the runbook parser finds trantor subcommands", refs.commands.sort().join() === "capacity,dispatch", refs.commands.join());
  ok("the runbook parser finds dispatcher routes, wildcard stripped, placeholders skipped", refs.routes.sort().join() === "/dispatcher/policy/rollback,/dispatcher/rollout", refs.routes.join());
  ok("the runbook parser finds bin scripts", refs.scripts.join() === "bin/migrate-dispatcher.mjs");
  const tree = (over = {}) => ({
    "/r/docs/reference/dispatcher.md": RB,
    "/r/bin/cli.mjs": 'case "capacity": run(); break;\ncase "dispatch": run(); break;',
    "/r/hub/routes/dispatcher-operations.mjs": "const r = { '/dispatcher/policy/rollback': 1 };\nif (P === '/dispatcher/rollout') {}",
    "/r/hub/routes/dispatcher.mjs": "",
    "/r/bin/migrate-dispatcher.mjs": "",
    ...over,
  });
  const rb = async (files) => PROBES["dispatcher-runbook"]({ ...fakeCtx({ files }), root: "/r" });
  ok("a runbook whose commands, routes and scripts all exist passes", (await rb(tree())).status === "pass");
  const noRoute = await rb(tree({ "/r/hub/routes/dispatcher-operations.mjs": "if (P === '/dispatcher/rollout') {}" }));
  ok("a runbook naming a route the hub does not serve fails and names it", noRoute.status === "fail" && /route \/dispatcher\/policy\/rollback/.test(noRoute.detail), noRoute.detail);
  const noCmd = await rb(tree({ "/r/bin/cli.mjs": 'case "capacity": run(); break;' }));
  ok("a runbook naming a dropped subcommand fails and names it", noCmd.status === "fail" && /trantor dispatch/.test(noCmd.detail), noCmd.detail);
  const files = tree(); delete files["/r/bin/migrate-dispatcher.mjs"];
  ok("a runbook naming a missing bin script fails", (await rb(files)).status === "fail");
  ok("a missing shipped dispatcher reference fails", (await PROBES["dispatcher-runbook"]({ ...fakeCtx(), root: "/r" })).status === "fail");

  const cap = (answer) => PROBES["dispatcher-fail-closed"]({ ...fakeCtx({ exec: answer }), root: "/r", node: "node" });
  const says = (json) => () => JSON.stringify(json);
  let argv = null;
  const planned = await cap((cmd, args) => { argv = [cmd, ...args]; return JSON.stringify({ localOnly: false, versioned: true, snapshotId: "s-abcdef0123456789", policyVersion: "v7" }); });
  ok("a planning view with snapshot and policy passes", planned.status === "pass" && /v7/.test(planned.detail), planned.detail);
  ok("the probe runs this tree's capacity CLI with --version 1 --json", argv?.join(" ") === "node /r/bin/capacity.mjs --version 1 --json", argv?.join(" "));
  ok("a planning view with no policy version fails", (await cap(says({ localOnly: false, versioned: true, snapshotId: "s-1" }))).status === "fail");
  const local = await cap(says({ localOnly: true, reason: "policy_missing", dispatchToken: null }));
  ok("local-only with a named cause and no token passes as failing closed", local.status === "pass" && /policy_missing/.test(local.detail), local.detail);
  ok("local-only with no cause fails", (await cap(says({ localOnly: true, dispatchToken: null }))).status === "fail");
  ok("local-only that still carries a dispatch token fails", (await cap(says({ localOnly: true, reason: "unreachable", dispatchToken: "tok" }))).status === "fail");
  ok("a reachable hub with no planning view passes as unversioned", (await cap(says({ versioned: false, localOnly: false, code: "dispatch_unavailable" }))).status === "pass");
  const refusedExit = () => { const e = new Error("exit 1"); e.stdout = JSON.stringify({ refused: true, status: 403, code: "permission_denied", localOnly: true }); throw e; };
  const refused = await cap(refusedExit);
  ok("a refusal (exit 1, JSON on stdout) passes and names the code", refused.status === "pass" && /permission_denied/.test(refused.detail), refused.detail);
  ok("a CLI that cannot run fails", (await cap(() => { throw new Error("ENOENT"); })).status === "fail");
  ok("output that is not JSON fails", (await cap(() => "hub unreachable")).status === "fail");
}

rmSync(TMP, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
