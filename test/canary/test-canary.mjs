#!/usr/bin/env node
// #14655: the feature canary. Registry and probes stay in step, every probe's verdicts are driven
// through a fake ctx, episodes announce once, and --daily posts while a plain run writes nothing.
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { execFile, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { loadRegistry, parseRegistry } from "../../lib/canary/registry.mjs";
import { PROBES } from "../../lib/canary/probes.mjs";
import { runCanary, advanceEpisodes, episodeMessage, canaryPlist, canaryDoctorRows, tally, CANARY_LABEL } from "../../lib/canary/canary.mjs";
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
ok("docs/FEATURES.md lists the 9 starting features", rows.length === 9, `got ${rows.length}`);
ok("every registry row has a probe", rows.every((r) => PROBES[r.id]), rows.filter((r) => !PROBES[r.id]).map((r) => r.id).join(","));
ok("every probe has a registry row", Object.keys(PROBES).every((id) => rows.some((r) => r.id === id)));
ok("each row carries a feature name and what it reads", rows.every((r) => r.feature && r.reads));
ok("parser ignores text outside the Registry table", parseRegistry("| `x` | a | b |\n## Registry\n| id | f |\n|---|---|\n| `y` | Y | r | #1 |\n## Next\n| `z` | Z |").map((r) => r.id).join() === "y");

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
  const script = join(ROOT, "bin", "canary.mjs");
  const xml = canaryPlist({ script, busDir: "/b", home: "/h", path: "/opt/homebrew/bin:/usr/bin" });
  ok("labelled com.trantor.canary", xml.includes(`<string>${CANARY_LABEL}</string>`));
  ok("runs --daily through /bin/bash -c", xml.includes("<string>/bin/bash</string><string>-c</string>") && xml.includes("&apos;--daily&apos;"));
  ok("resolves node at exec time, no pinned node", xml.includes("command -v node") && !/Cellar\/node\/\d/.test(xml));
  ok("scheduled daily at 09:30, not at load", xml.includes("<key>Hour</key><integer>9</integer>") && xml.includes("<key>Minute</key><integer>30</integer>") && xml.includes("<key>RunAtLoad</key><false/>"));
  ok("carries PATH and AGENT_BUS_DIR for the resolver", xml.includes("<key>PATH</key><string>/opt/homebrew/bin:/usr/bin</string>") && xml.includes("<key>AGENT_BUS_DIR</key><string>/b</string>"));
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
  const features = join(TMP, "FEATURES.md");
  writeFileSync(features, "## Registry\n| id | feature | reads | origin |\n|---|---|---|---|\n| `ghost-probe` | A feature with no probe | nothing | #0 |\n");
  const bus = (name) => { const d = join(TMP, name); mkdirSync(d, { recursive: true }); writeFileSync(join(d, "config.json"), JSON.stringify({ ownerIdentity: "canary-owner" })); return d; };
  const runBin = (busDir, extra) => new Promise((resolve) => {
    execFile(process.execPath, [join(ROOT, "bin", "canary.mjs"), ...extra], { env: { ...process.env, AGENT_BUS_DIR: busDir, RELAY_URL: hub, TRANTOR_FEATURES_PATH: features }, encoding: "utf8" },
      (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }));
  });

  const plainBus = bus("plain");
  const plain = await runBin(plainBus, ["--json"]);
  ok("a plain run exits 1 on a failing feature", plain.code === 1, `${plain.code} ${plain.stderr}`);
  ok("a plain run prints the verdict as JSON", (() => { try { return JSON.parse(plain.stdout).results[0].status === "fail"; } catch { return false; } })(), plain.stdout.slice(0, 200));
  ok("a plain run writes nothing and posts nothing", !existsSync(join(plainBus, "canary")) && sends.length === 0);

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
  ok("a refused post leaves the episode closed so tomorrow retries", !episodes["ghost-probe"]);
  status = 200;
  const before = sends.length;
  await runBin(refusedBus, ["--daily"]);
  ok("the retry posts once the hub accepts", sends.length === before + 2, `${sends.length - before} new sends`);
  server.close();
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
  const fresh = readFileSync(log, "utf8").length;
  writeFileSync(launchctlExit, "5");
  const bad = await runInstall();
  ok("a refused bootstrap exits 1 naming the job as NOT loaded", bad.code === 1 && /NOT loaded/.test(bad.stderr), `${bad.code} ${bad.stderr}`);
  ok("the refused bootstrap was retried before failing", readFileSync(log, "utf8").length - fresh > 0 && calls().filter((c) => c[0] === "bootstrap").length >= 3);
}

rmSync(TMP, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
