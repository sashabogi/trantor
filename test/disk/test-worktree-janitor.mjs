#!/usr/bin/env node
// #12269 janitor tests — temp HOME, injected exec/remove/log, fixed clock: no real
// simctl, opencode, docker, git deletion, and nothing outside the temp dir is touched.
import * as nodeFs from "node:fs";
import {
  mkdtempSync, mkdirSync, rmSync, writeFileSync, utimesSync, readdirSync, existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildDiskReport, runClean, runDisk, formatHuman, launchdPlist, diskLauncherBody, freedOnDiskBytes,
  scanStaleWorktrees, scanNestedBuildOutput, DAY, WORKTREE_IDLE_MAX, BUILD_OUTPUT_IDLE_MAX,
} from "../../lib/disk.mjs";

let pass = 0, fail = 0;
const ok = (name, cond, detail = "") => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${detail ? " — " + detail : ""}`); }
};

console.log("# trantor worktree janitor tests");

// realpath first: macOS tmpdir() hands out /var/... which resolves to /private/var/...,
// and assertUnderHome's resolve() would otherwise fail the startsWith(HOME) check.
const HOME = nodeFs.realpathSync(mkdtempSync(join(tmpdir(), "trantor-janitor-home-")));
const fixtureFs = { ...nodeFs, statfsSync: () => ({ bsize: 1024 ** 3, blocks: 500, bavail: 150 }) };
const NOW = 1_800_000_000_000;
const OLD7 = NOW - 8 * DAY;   // beyond the 7-day worktree window

const ROOT = join(HOME, ".agent-bus", "worktrees");
const wt = (proj, seat) => join(ROOT, proj, seat);

// Backdate a whole tree to `t` — the age rules read max mtime over files AND dirs.
function ageTree(root, t) {
  utimesSync(root, new Date(t), new Date(t));
  let entries = [];
  try { entries = readdirSync(root, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const p = join(root, e.name);
    if (e.isDirectory()) ageTree(p, t);
    else { try { utimesSync(p, new Date(t), new Date(t)); } catch {} }
  }
}

// Canned exec: answers by command shape. `dirty` maps worktree path -> porcelain output;
// `tracked` maps rel path -> ls-files output; `psLines` is the ps snapshot.
function makeExec({ dirty = {}, statusFailures = [], tracked = {}, psLines = [], cwdDirs = [] } = {}) {
  const calls = [];
  const exec = (file, args) => {
    calls.push([file, args]);
    const a = args.join(" ");
    if (file === "lsof" && args.includes("+D")) return { stdout: "", status: 1 };
    if (file === "lsof") return { stdout: ["n/", ...cwdDirs.map((c) => `n${c}`)].join("\n"), status: 0 };
    if (file === "ps") return { stdout: psLines.join("\n"), status: 0 };
    if (file === "git" && a.includes("status --porcelain")) {
      const cwd = args[args.indexOf("-C") + 1];
      if (statusFailures.includes(cwd)) return { stdout: "", stderr: "not a git worktree", status: 1 };
      return { stdout: dirty[cwd] || "", status: 0 };
    }
    if (file === "git" && args.includes("check-ignore")) return { status: 0, stdout: "" };
    if (file === "git" && a.includes("ls-files")) {
      const rel = args[args.indexOf("--") + 1] || "";
      return { stdout: tracked[rel] || "", status: 0 };
    }
    if (file === "git" && a.includes("worktree remove")) return { stdout: "", stderr: "", status: 0 };
    if (file === "xcrun") return { stdout: "", status: 1 };
    if (file === "opencode") return { stdout: "", status: 1 };
    return { stdout: "", status: 1 };
  };
  return { exec, calls };
}

try {
  // ---- fixtures ----
  // "fresh" means NOW on the FIXED clock: real creation time drifts stale against it, so
  // every must-stay-fresh tree is explicitly stamped with NOW (as test-disk.mjs does).
  const idle = wt("proj", "idle-clean");       // 8d old, clean, dead → inventory only
  const dirty = wt("proj", "dirty");           // 8d old, uncommitted changes → KEPT, NAMED
  const statusUnknown = wt("proj", "status-unknown"); // old, but git status failed → KEPT
  const fresh = wt("proj", "fresh");           // touched now → KEPT
  const live = wt("proj", "live");             // a live process names its path → KEPT
  const stamped = wt("proj", "stamped");       // crew row alone → KEPT
  for (const w of [idle, dirty, statusUnknown, fresh, live, stamped]) {
    mkdirSync(join(w, "src"), { recursive: true });
    writeFileSync(join(w, "src", "a.js"), "x".repeat(2048));
  }
  // Keep the fresh fixture separate so idle stays in the old-seat inventory.
  const ddFresh = join(fresh, ".agent-bus-out", "build2", "DerivedData");

  // nested build output inside the dead seat's scratch — created BEFORE the whole tree
  // is aged, so every nested path carries the old stamp
  const dd = join(idle, ".agent-bus-out", "build", "DerivedData");
  const xcr = join(idle, ".agent-bus-out", "shots", "run.xcresult");
  const ddTop = join(idle, ".agent-bus-out", "DerivedData"); // top-level: scratch rule owns it
  const ddTracked = join(idle, ".agent-bus-out", "vendored", "target");
  for (const p of [dd, xcr, ddFresh, ddTop, ddTracked]) {
    mkdirSync(p, { recursive: true });
    writeFileSync(join(p, "blob.bin"), "b".repeat(4096));
  }
  ageTree(idle, OLD7);
  ageTree(fresh, NOW);
  ageTree(stamped, NOW);

  const { exec } = makeExec({
    psLines: [`100 1 node /fixture/crew-runner.mjs live ${live}`, "101 100 worker"],
    dirty: { [dirty]: " M src/a.js" },
    statusFailures: [statusUnknown],
    tracked: { [join(".agent-bus-out", "vendored", "target")]: "some/file" },
  });

  // ---- scanStaleWorktrees ----
  console.log("\nscanStaleWorktrees inventories idle worktrees without planning removals:");
  const stale = scanStaleWorktrees({ fs: fixtureFs, exec, home: HOME, referenceText: new Map([["proj", ""], ["trantor", ""], ["p12268", ""]]), now: NOW, worktreesRoot: ROOT, entryBudget: 50_000 });
  const inventory = stale.stale.map((p) => p.path);
  ok("seat inventory has no deletions", stale.plan.length === 0);
  ok("idle 8d clean dead worktree is reported", inventory.includes(idle), JSON.stringify(inventory));
  ok("the inventory item carries its size (src file + 4 nested blobs)",
    stale.stale.find((p) => p.path === idle)?.bytes === 2048 + 4 * 4096,
    String(stale.stale.find((p) => p.path === idle)?.bytes));
  const keptReasons = Object.fromEntries(stale.kept.map((k) => [k.path, k.reason]));
  ok("a worktree with uncommitted changes is kept", !!keptReasons[dirty]);
  ok("the kept dirty worktree is NAMED with its reason", (keptReasons[dirty] || "").includes("uncommitted changes"), keptReasons[dirty]);
  ok("a failed git status keeps the whole worktree out of the idle inventory",
    !inventory.includes(statusUnknown) && (keptReasons[statusUnknown] || "").includes("could not determine git status"),
    JSON.stringify({ inventory, kept: keptReasons[statusUnknown] }));
  ok("a freshly touched worktree is kept", !!keptReasons[fresh], JSON.stringify(Object.keys(keptReasons)));
  ok("a worktree a live process uses is kept", !!keptReasons[live]);
  ok("a freshly touched worktree is kept by the age rule", (keptReasons[stamped] || "").includes("touched within 7 days"), keptReasons[stamped]);
  ageTree(stamped, OLD7);
  const statePath = join(HOME, ".agent-bus", "crew-windows.txt");
  const scan = (run = exec) => scanStaleWorktrees({ fs: fixtureFs, exec: run, home: HOME, referenceText: new Map([["proj", ""], ["trantor", ""], ["p12268", ""]]), now: NOW, worktreesRoot: ROOT, entryBudget: 50_000 });
  const stale2 = scan();
  ok("an old clean seat without a crew row or process is reported", stale2.stale.some(p => p.path === stamped));
  writeFileSync(statePath, "proj\therdr\tstamped\tp1\nother\therdr\tidle-clean\tp2\n");
  const stale3 = scan();
  ok("#12268: a crew row alone no longer keeps an old clean seat", stale3.stale.some(p => p.path === stamped)
    && !stale3.kept.some(k => k.path === stamped));
  ok("the same persona in another project does not hold this seat", stale3.stale.some(p => p.path === idle));
  const stampPath = join(HOME, ".agent-bus", "turnstamp-idle-clean-proj.json");
  writeFileSync(stampPath, "{}");
  utimesSync(stampPath, new Date(NOW), new Date(NOW));
  ok("fresh turnstamp does not replace crew liveness", scan().stale.some(p => p.path === idle));
  const unrelated = makeExec({ psLines: [`200 1 /bin/sh ${idle}/some-server`] }).exec;
  ok("a path mentioned by an unrelated process does not become crew liveness", scan(unrelated).stale.some(p => p.path === idle));
  const missingPs = (file, args) => file === "ps" ? { stdout: "", status: 1 } : exec(file, args);
  ok("failed process lookup keeps worktrees", scan(missingPs).stale.length === 0);
  const seatsDir = join(HOME, ".agent-bus", "seats");
  mkdirSync(seatsDir, { recursive: true });
  writeFileSync(join(seatsDir, "proj-idle-clean.runner.json"), JSON.stringify({ label: "promoted", dir: "/fixture/source" }));
  const promoted = makeExec({ psLines: ["300 1 node /fixture/crew-runner.mjs promoted /fixture/source", "301 300 worker"] }).exec;
  ok("a promoted runner record keeps the seat without a crew row", !scan(promoted).stale.some(p => p.path === idle));
  const source = makeExec({ psLines: ["400 1 node /fixture/crew-runner.mjs live /fixture/main"] }).exec;
  const sourceExec = (file, args) => file === "git" && args.includes("list")
    ? { stdout: "worktree /fixture/main\n", status: 0 } : source(file, args);
  ok("an ordinary runner is found by its source checkout", !scan(sourceExec).stale.some(p => p.path === live));

  // ---- scanNestedBuildOutput ----
  console.log("\nscanNestedBuildOutput finds DerivedData/xcresult/target inside scratch:");
  const nested = scanNestedBuildOutput({ fs: fixtureFs, exec, home: HOME, referenceText: new Map([["proj", ""], ["trantor", ""], ["p12268", ""]]), now: NOW, worktreesRoot: ROOT, entryBudget: 50_000 });
  const nPlanned = nested.plan.map((p) => p.path);
  ok("nested DerivedData older than 3d is planned", nPlanned.includes(dd), JSON.stringify(nPlanned));
  ok("nested *.xcresult older than 3d is planned", nPlanned.includes(xcr));
  ok("fresh nested DerivedData is kept", nested.kept.some((k) => k.path === ddFresh));
  ok("top-level DerivedData is NOT planned here (the 2d scratch rule owns it)", !nPlanned.includes(ddTop));
  ok("git-tracked nested target is kept", nested.kept.some((k) => k.path === ddTracked && k.reason.includes("git-tracked")));
  ok("nothing under the live seat is planned", !nPlanned.some((p) => p.startsWith(live)));

  // ---- buildDiskReport integrates both scans ----
  console.log("\nbuildDiskReport carries the new plan types and keeps:");
  const report = buildDiskReport({ fs: fixtureFs, exec, home: HOME, referenceText: new Map([["proj", ""], ["trantor", ""], ["p12268", ""]]), now: NOW, worktreesRoot: ROOT, entryBudget: 50_000 });
  ok("report inventories old seats without a whole-seat plan",
    report.seats.stale.some(p => p.path === idle) && !report.plan.some(p => p.type === "seat-worktree" || p.path === idle));
  ok("nested output is counted once", report.plan.filter(p => p.path && dd.startsWith(p.path)).length === 1);
  ok("report kept names the dirty worktree", report.kept.some((k) => k.path === dirty && k.reason.includes("uncommitted changes")));
  const human = formatHuman(report);
  ok("the human report prints the dirty worktree by name", human.includes(dirty) && human.includes("uncommitted changes"));
  const onDisk = report.plan.filter((p) => ["build-dir", "scratch-entry", "build-output", "build-junk", "drill-output"].includes(p.type));
  ok("freedOnDiskBytes counts every on-disk plan item",
    freedOnDiskBytes(report.plan) === onDisk.reduce((n, p) => n + (p.bytes || 0), 0),
    String(freedOnDiskBytes(report.plan)));
  ok("the worktree size does not count toward reclaimed bytes",
    freedOnDiskBytes([{ type: "seat-worktree", path: idle, bytes: 2048 }]) === 0);

  // ---- runClean ----
  console.log("\nrunClean prints before removing and respects the belts:");
  const removed = [];
  const events = [];
  const cleanExec = makeExec({ dirty: {} }).exec;
  const results = await runClean(
    { plan: [
      { type: "seat-worktree", path: idle, project: "proj", seat: "idle-clean", bytes: 2048 },
      { type: "seat-worktree", path: join(HOME, "outside", "escape"), bytes: 1 },
      { type: "build-output", path: dd, bytes: 4096 },
    ] },
    { exec: cleanExec, home: HOME, referenceText: new Map([["proj", ""], ["trantor", ""], ["p12268", ""]]), now: NOW, worktreesRoot: ROOT,
      remove: (p) => { events.push(["rm", p]); removed.push(p); }, log: (l) => events.push(["log", l]) },
  );
  const logIdx = events.findIndex((e) => e[0] === "log" && e[1].includes(dd));
  const rmIdx = events.findIndex((e) => e[0] === "rm");
  ok("the print line lands before any removal", logIdx !== -1 && rmIdx !== -1 && logIdx < rmIdx, JSON.stringify(events));
  ok("the print line names type, path and size", /removing build-output.*\(~4 KB\)/.test(events[logIdx]?.[1] || ""), events[logIdx]?.[1]);
  ok("a path outside the worktrees root is refused", results.some((r) => !r.ok && r.path?.includes("outside") && r.error.includes("not under")));
  ok("nothing outside the root was removed", !removed.some((p) => p.includes("outside")));
  ok("legacy whole-seat plans are refused", !results[0].ok && results[0].error.includes("never disposable"), JSON.stringify(results));
  ok("build-output is removed via the injected remove", removed.includes(dd));

  console.log("\nrunClean refuses a worktree that turned dirty between scan and clean:");
  const dirtyExec = makeExec({ dirty: { [idle]: " M src/a.js" } }).exec;
  const results2 = await runClean(
    { plan: [{ type: "build-output", path: dd, project: "proj", seat: "idle-clean", bytes: 4096 }] },
    { exec: dirtyExec, home: HOME, referenceText: new Map([["proj", ""], ["trantor", ""], ["p12268", ""]]), now: NOW, worktreesRoot: ROOT, remove: () => { throw new Error("must not be called"); }, log: () => {} },
  );
  ok("the re-check fails the item with the dirty reason", results2.length === 1 && !results2[0].ok && results2[0].error.includes("uncommitted changes"), JSON.stringify(results2));

  console.log("\nrunClean checks crew ownership again before each on-disk deletion:");
  mkdirSync(join(idle, "target"), { recursive: true });
  const racePlan = [
    { type: "drill-output", path: join(idle, ".agent-bus-out") },
    { type: "build-dir", path: join(idle, "target") },
    { type: "scratch-entry", path: join(idle, ".agent-bus-out", "build") },
    { type: "build-output", path: dd },
  ];
  // #18948: a seat that turned live keeps everything except idle .agent-bus-out build output
  // with no process inside it — the last item is that output and may go.
  const cwdRemoved = [];
  const cwdRace = await runClean({ plan: racePlan }, {
    exec: cleanExec, home: HOME, referenceText: new Map([["proj", ""], ["trantor", ""], ["p12268", ""]]), now: NOW, log: () => {}, cwds: () => [join(idle, "src")],
    remove: (p) => cwdRemoved.push(p),
  });
  ok("a process that moved into the seat keeps its worktree and non-output items", cwdRace.length === 4
    && cwdRace.slice(0, 3).every(r => !r.ok && /live process/.test(r.error))
    && cwdRace[3].ok && cwdRemoved.includes(dd), JSON.stringify(cwdRace));
  writeFileSync(statePath, "");
  const processRemoved = [];
  const processRace = await runClean({ plan: racePlan }, {
    exec: promoted, home: HOME, referenceText: new Map([["proj", ""], ["trantor", ""], ["p12268", ""]]), now: NOW, log: () => {},
    remove: (p) => processRemoved.push(p),
  });
  ok("a restarted runner keeps its worktree and non-output items", processRace.length === 4
    && processRace.slice(0, 3).every(r => !r.ok && /live crew processes/.test(r.error))
    && processRace[3].ok && processRemoved.includes(dd), JSON.stringify(processRace));

  // ---- runDisk --dry-run never cleans ----
  console.log("\nrunDisk: --dry-run wins over --clean:");
  const noRemove = () => { throw new Error("dry-run must not remove"); };
  const dry = await runDisk({ fs: fixtureFs, args: ["--clean", "--dry-run"], exec, home: HOME, referenceText: new Map([["proj", ""], ["trantor", ""], ["p12268", ""]]), now: NOW, worktreesRoot: ROOT, remove: noRemove, log: () => {} });
  ok("dry run reports a plan", dry.report.plan.length > 0);
  ok("dry run cleans nothing", dry.results.length === 0 && dry.clean === false);
  const wet = await runDisk({ fs: fixtureFs, args: ["--clean"], exec, home: HOME, referenceText: new Map([["proj", ""], ["trantor", ""], ["p12268", ""]]), now: NOW, worktreesRoot: ROOT, remove: noRemove, log: () => {} });
  ok("without --dry-run the clean runs (results recorded)", wet.clean === true && wet.results.length > 0);

  // ---- #12268: dead-seat output pruning, live protection, dry-run ----
  console.log("\n#12268 dead worktrees lose build and drill output; live ones are untouched:");
  const P = "p12268";
  const rowSeat = wt(P, "row-clean");   // dead, crew row, clean, old → output only
  const dirtySeat = wt(P, "dirty-dead"); // dead, uncommitted → kept, output retained
  const oldDirtySeat = wt(P, "old-dirty"); // old and dirty → keep all
  const liveSeat = wt(P, "live-cwd");    // a process cwd inside → untouched
  for (const w of [rowSeat, dirtySeat, oldDirtySeat, liveSeat]) {
    mkdirSync(join(w, "src", "build"), { recursive: true });
    writeFileSync(join(w, "src", "build", "hand.js"), "source");
    writeFileSync(join(w, "src", "a.js"), "source");
    for (const junk of ["node_modules/pkg", "target/debug", ".next/cache", ".agent-bus-out/run-derived/DerivedData", "app/dist"]) {
      mkdirSync(join(w, ...junk.split("/")), { recursive: true });
      writeFileSync(join(w, ...junk.split("/"), "blob.bin"), "j".repeat(1000));
    }
    mkdirSync(join(w, "flutter", "bin", "build"), { recursive: true });
    ageTree(w, OLD7);
  }
  // Ensure this worktree crosses the whole-tree age threshold; its dirtiness must win.
  ageTree(oldDirtySeat, OLD7);
  writeFileSync(statePath, `${P}\therdr\trow-clean\tp1\n${P}\therdr\tdirty-dead\tp2\n${P}\therdr\told-dirty\tp3\n`);
  const fx = makeExec({ dirty: { [dirtySeat]: " M src/a.js", [oldDirtySeat]: " M src/a.js" }, cwdDirs: [join(liveSeat, "src")] });
  const dep = { fs: fixtureFs, exec: fx.exec, cwds: () => [join(liveSeat, "src")], home: HOME, referenceText: new Map([["proj", ""], ["trantor", ""], ["p12268", ""]]), now: NOW, worktreesRoot: ROOT, entryBudget: 50_000, log: () => {} };
  const rep1 = buildDiskReport(dep);
  const rowItems = rep1.plan.filter((p) => String(p.path).startsWith(rowSeat));
  ok("a dead seat WITH a crew row loses only its five output directories",
    rowItems.length === 5 && rowItems.every(p => p.path !== rowSeat && p.type !== "seat-worktree"), JSON.stringify(rowItems.map((p) => p.type)));
  const oldDirtyItems = rep1.plan.filter((p) => String(p.path).startsWith(oldDirtySeat));
  ok("an old dirty seat is KEPT whole and its build/drill output is kept",
    !oldDirtyItems.some((p) => p.type === "seat-worktree")
    && oldDirtyItems.length === 0
    && oldDirtyItems.every((p) => ["build-junk", "drill-output"].includes(p.type))
    && rep1.kept.some((k) => k.path === oldDirtySeat && k.reason.includes("uncommitted changes")),
    JSON.stringify({ plan: oldDirtyItems.map((p) => `${p.type}:${p.path.slice(oldDirtySeat.length + 1)}`),
      kept: rep1.kept.filter((k) => k.path === oldDirtySeat) }));
  const dirtyTypes = rep1.plan.filter((p) => String(p.path).startsWith(dirtySeat)).map((p) => `${p.type}:${p.path.slice(dirtySeat.length + 1)}`).sort();
  ok("a dirty dead seat keeps all output", dirtyTypes.length === 0, JSON.stringify(dirtyTypes));
  ok("src/build and flutter/**/build are never planned",
    !rep1.plan.some((p) => p.path.includes(join("src", "build")) || p.path.includes(join("flutter", "bin"))));
  ok("a live seat releases only its idle unopened build output",
    JSON.stringify(rep1.plan.filter(p => String(p.path).startsWith(liveSeat)).map(p => p.path))
      === JSON.stringify([join(liveSeat, ".agent-bus-out", "run-derived", "DerivedData")]));
  const dryRun = await runDisk({ fs: fixtureFs, args: ["--daily", "--dry-run"], ...dep, remove: () => { throw new Error("dry-run must not remove"); } });
  const dryText = formatHuman(dryRun.report);
  ok("--dry-run removes nothing and prints each path it would remove",
    dryRun.results.length === 0 && existsSync(join(dirtySeat, "node_modules")) && existsSync(join(dirtySeat, ".agent-bus-out"))
    && dryText.includes(dirtySeat) && dryText.includes("uncommitted changes"));
  console.log(dryText.split("\n").filter((l) => l.includes(P)).map((l) => l.replace(HOME, "~")).join("\n"));
  const real = await runDisk({ fs: fixtureFs, args: ["--clean"], ...dep });
  const retained = ["node_modules", "target", ".next", ".agent-bus-out", join("app", "dist")].every((n) => existsSync(join(dirtySeat, n)));
  ok("clean preserves dirty seat outputs and source",
    retained && existsSync(join(dirtySeat, "src", "a.js")) && existsSync(join(dirtySeat, "src", "build", "hand.js")));
  ok("clean never touches the live worktree",
    existsSync(join(liveSeat, "node_modules")) && existsSync(join(liveSeat, ".agent-bus-out")) && existsSync(join(liveSeat, "target")));
  ok("clean preserves the seat and its source while removing the old builds",
    existsSync(join(rowSeat, "src", "a.js")) && !existsSync(join(rowSeat, "target"))
    && !fx.calls.some(([f, a]) => f === "git" && a.includes("remove")) && real.results.every(r => r.ok));
  const outside = join(HOME, "project-checkout");
  mkdirSync(join(outside, ".agent-bus-out"), { recursive: true });
  const outsideRes = await runClean({ plan: [{ type: "drill-output", path: join(outside, ".agent-bus-out") }] }, { ...dep, remove: () => { throw new Error("no"); } });
  ok("a drill dir outside the worktrees root is refused", !outsideRes[0].ok && existsSync(join(outside, ".agent-bus-out")));

  // ---- launchd plist is hourly ----
  console.log("\nlaunchdPlist schedules hourly and its launcher passes --daily:");
  const plist = launchdPlist({ bus: "/x/bus", logPath: "/x/log" });
  ok("no Weekday key (every day, not just Monday)", !plist.includes("Weekday"));
  ok("fires hourly", !plist.includes("<key>Hour</key>") && plist.includes("<key>Minute</key>"));
  // #15497: the plist execs only the named launcher; #14646: the launcher resolves node at exec time
  ok("execs the named launcher, never /bin/bash",
    plist.includes("<array><string>/x/bus/launchers/trantor-disk</string></array>") && !plist.includes("/bin/bash"));
  const body = diskLauncherBody("/x/bin/disk.mjs");
  ok("the launcher runs --daily with node resolved at exec time", body.includes("'--daily'") && /command -v node/.test(body) && !/Cellar\/node/.test(body));

  // ---- constants ----
  ok("worktree idle window is 7 days", WORKTREE_IDLE_MAX === 7 * DAY);
  ok("build-output idle window is 2 days", BUILD_OUTPUT_IDLE_MAX === 2 * DAY);
} finally {
  rmSync(HOME, { recursive: true, force: true });
}
console.log(`\n${fail === 0 ? "✅" : "❌"} worktree janitor: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
