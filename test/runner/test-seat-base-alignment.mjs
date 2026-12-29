#!/usr/bin/env node
// #15745/#15901: align inside a seat worktree, including successive contracts on one card.
import http from "node:http";
import { seatRules } from "../../bin/crew-payload.mjs";
import { runInNewContext } from "node:vm";
import { spawn, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { drillEnv, reapOnExit } from "../drill-env.mjs";
import { whileRunning, stopRunner } from "../lib/drill-waits.mjs";

let passed = 0, failed = 0;
function check(name, condition) {
  console.log(`${condition ? "PASS" : "FAIL"} ${name}`);
  condition ? passed++ : failed++;
}
const git = (dir, ...args) => execFileSync("git", ["-c", "user.name=drill", "-c", "user.email=drill@example.test", ...args], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const read = path => { try { return readFileSync(path, "utf8"); } catch { return ""; } };
mkdirSync(resolve(".agent-bus-out"), { recursive: true });
const root = mkdtempSync(join(resolve(".agent-bus-out"), "seat-base-"));

// Exercise the delivery block directly to force skips that normal explicit-base policy prevents.
async function alignmentGuardScenarios() {
  const source = read(resolve("bin/crew-runner.mjs"));
  const start = source.indexOf("    const wakeCards = new Map();");
  const end = source.indexOf("    const baseText =", start);
  if (start < 0 || end < 0) throw new Error("runner alignment block not found");
  const block = source.slice(start, end);
  const base = "a".repeat(40), head = "b".repeat(40);
  const cases = [
    { reason: "no card bound to this wake", card: 0 },
    { reason: "not in its seat worktree", inSeat: false },
    { reason: "alignForContract false", align: false },
    { reason: "alignment refused: fixture dirty worktree", refused: true },
    { reason: "aligned but HEAD still lacks the base" },
    { name: "aligned HEAD contains base", contains: true },
    { name: "no stated base keeps implicit policy", stated: false, align: false },
  ];
  for (const entry of cases) {
    const calls = [], saved = [];
    let turns = 0;
    const context = {
      resumedAfterAsk: false, sessionCard: 15745, wakeForTurn: [], baseReadFailure: null,
      SESSION: "codex:seat-base", PROJ: "seat-base", PERSONA: "codex",
      TURN_DIR: "/fixture/seat", IN_SEAT_WORKTREE: entry.inSeat ?? true,
      resolveWakeCard: async () => entry.card ?? 15745,
      servedContractCard: () => 15745,
      contractBase: () => entry.stated === false ? "" : base,
      cardContractBase: () => "", contractSender: () => "owner:seat-base", orchestratorTarget: async () => "owner:seat-base",
      originMainHead: () => base,
      shouldAlignForContract: () => entry.align ?? true,
      resolvesHere: () => true,
      gitOut: args => args[0] === "remote" ? "" : head,
      spawnSync: (command, args) => {
        if (command === "git" && args[0] === "fetch") return { status: 1 };
        if (command !== "git" || args.join(" ") !== `merge-base --is-ancestor ${base} HEAD`) {
          throw new Error(`unexpected command: ${command} ${args.join(" ")}`);
        }
        return { status: entry.contains ? 0 : 1 };
      },
      alignSeatWorktree: () => entry.refused
        ? { ok: false, reason: "fixture dirty worktree" }
        : { ok: true },
      assigners: [{ from: "owner:seat-base", id: 1 }],
      api: async (path, body) => { if (path.startsWith("/card?")) return { task: { id: 15745, log: [] } }; calls.push({ path, body }); },
      outbox: { post: async body => { calls.push({ path: "/send", body }); } },
      log: () => {}, pendingWake: [{ id: 1 }], pendingBcast: [],
      savePending: wake => saved.push(wake),
      startTurn: () => { turns++; },
    };
    context.settle = () => { context.pendingWake = []; };
    await runInNewContext(`(async () => {
${block}
startTurn();
})()`, context);
    const alerts = calls.filter(call => call.path === "/send");
    const moves = calls.filter(call => call.path === "/task/update");
    const name = entry.reason || entry.name;
    if (entry.reason) {
      check(`guard: ${name}: no turn starts`, turns === 0);
      check(`guard: ${name}: one specific assigner alert`, alerts.length === 1
        && alerts[0].body.to === "owner:seat-base" && alerts[0].body.kind === "alert"
        && alerts[0].body.text.includes(entry.reason)
        && [base, head, "#15745"].every(value => alerts[0].body.text.includes(value)));
      check(`guard: ${name}: card blocked with same evidence`, moves.length === 1
        && moves[0].body.id === 15745 && moves[0].body.status === "blocked"
        && moves[0].body.note === alerts[0]?.body.text);
      check(`guard: ${name}: wake consumed once`, context.pendingWake.length === 0
        && saved.length === 1 && saved[0].length === 0);
    } else {
      check(`guard: ${name}: turn starts without alert or block`, turns === 1 && calls.length === 0);
    }
  }
}

async function scenario(mode) {
  const repeat = mode.startsWith("repeat");
  const home = join(root, mode), repo = join(home, "main");
  const project = "seat-base", seat = join(home, ".agent-bus", "worktrees", project, "codex");
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  git(repo, "commit", "--allow-empty", "-qm", "initial");
  git(repo, "worktree", "add", "-b", "seat/codex", seat);
  writeFileSync(join(seat, "seat.txt"), "unharvested seat work\n");
  git(seat, "add", "seat.txt");
  git(seat, "commit", "-qm", "seat work #15745");
  const tip = git(seat, "rev-parse", "HEAD");
  // Repeated contracts create their integration base after the first turn.
  if (mode === "merged") git(repo, "merge", "--no-ff", "-m", "integrate seat", "seat/codex");
  else if (!repeat) {
    writeFileSync(join(repo, "main.txt"), "independent integration\n");
    git(repo, "add", "main.txt");
    git(repo, "commit", "-qm", "independent integration");
  }
  let base = repeat ? tip : git(repo, "rev-parse", "HEAD");
  if (mode === "not-seat") base = tip;
  const firstBase = base;
  let firstCommit = "";
  if (mode.startsWith("remote") || mode === "missing") {
    const origin = join(home, "origin");
    git(repo, "clone", "--no-local", repo, origin);
    git(repo, "remote", "add", "origin", origin);
    if (mode !== "remote-diverged") git(origin, "merge", "--no-ff", "-m", "integrate remote seat", tip);
    else git(origin, "commit", "--allow-empty", "-qm", "remote integration");
    if (mode === "remote-trunk") git(origin, "branch", "-m", "trunk");
    base = mode.startsWith("remote") ? git(origin, "rev-parse", "HEAD") : "0123456789012345678901234567890123456789";
    let absent = false;
    try { git(seat, "cat-file", "-e", `${base}^{commit}`); } catch { absent = true; }
    check(`${mode}: contract base is absent before runner starts`, absent);
    if (mode === "remote-known" || mode === "remote-offline") git(repo, "fetch", "origin", base);
    if (mode === "remote-offline") git(repo, "remote", "set-url", "origin", join(home, "absent-origin"));
    if (mode === "remote-ancestor") git(origin, "commit", "--allow-empty", "-qm", "newer than pinned base");
    if (mode === "remote-dirty") writeFileSync(join(seat, "unfinished.txt"), "keep me\n");
  }
  if (mode === "dirty") writeFileSync(join(seat, "unfinished.txt"), "keep me\n");
  const log = join(home, "turn.log"), fakebin = join(home, "bin");
  mkdirSync(fakebin);
  writeFileSync(join(fakebin, "codex"), '#!/bin/sh\nif grep -q "NEW BUS MESSAGE" "$HOME/.agent-bus/turn-codex-seat-base.txt"; then\n  git rev-parse HEAD >> "$ALIGN_TEST_LOG"\nfi\n', { mode: 0o755 });
  if (repeat) writeFileSync(join(fakebin, "codex"), `#!/bin/sh
set -e
if grep -q "NEW BUS MESSAGE" "$HOME/.agent-bus/turn-codex-seat-base.txt"; then
  git rev-parse HEAD >> "$ALIGN_TEST_LOG"
  if [ ! -f "$ALIGN_TEST_LOG.commit" ]; then
    echo "first slice" > slice.txt
    git add slice.txt
    git -c user.name=drill -c user.email=drill@example.test commit -qm "first slice #15745"
    touch "$ALIGN_TEST_LOG.commit"
  fi
  echo "slice completed"
fi
`, { mode: 0o755 });
  let delivered = 0;
  const moves = [], sends = [];
  const hub = http.createServer((req, res) => {
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      const path = new URL(req.url, "http://fixture").pathname;
      let result = { ok: true };
      if (path === "/inbox") result = { messages: [], cursor: 0 };
      if (path === "/lessons") result = { lessons: [] };
      if (path === "/card") result = { task: mode === "no-card" ? null : { id: 15745, title: "Align contract base", status: "doing", assignee: "codex:seat-base" } };
      if (path === "/task/update") moves.push(JSON.parse(body));
      if (path === "/send") sends.push(JSON.parse(body));
      if (path === "/poll") {
        let next = delivered === 0;
        if (repeat && delivered === 1 && sends.some(send => send.kind === "receipt" && send.re === 1)) {
          firstCommit = git(seat, "rev-parse", "HEAD");
          if (mode === "repeat") git(repo, "merge", "--no-ff", "-m", "integrate first slice", firstCommit);
          else {
            writeFileSync(join(repo, "second.txt"), "independent second base\n");
            git(repo, "add", "second.txt");
            git(repo, "commit", "-qm", "independent second base");
          }
          base = git(repo, "rev-parse", "HEAD");
          next = true;
        }
        if (next) delivered++;
        result = { messages: next ? [{ id: delivered, ts: Date.now(), from: "owner:seat-base", to: "codex:seat-base", text: `contract: card #15745\nbase: ${base}` }] : [], cursor: delivered };
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(result));
    });
  });
  await new Promise(resolve => hub.listen(0, "127.0.0.1", resolve));
  const env = drillEnv({ HOME: home, RELAY_PROJECT: project,
    RELAY_URL: `http://127.0.0.1:${hub.address().port}`, PATH: `${fakebin}:${process.env.PATH}`,
    ALIGN_TEST_LOG: log, CREW_KICKOFF: "" });
  if (mode === "not-seat") env.TRANTOR_NO_WORKTREE = "1";
  const runner = reapOnExit(spawn(process.execPath, [resolve("bin/crew-runner.mjs"), "codex", mode === "not-seat" ? repo : seat], {
    cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"],
    env,
  }));
  let output = "";
  runner.stdout.on("data", chunk => { output += chunk; });
  runner.stderr.on("data", chunk => { output += chunk; });
  try {
    await whileRunning(runner, () => {
      const starts = read(log).trim().split(/\n/).filter(Boolean).length;
      const refused = moves.some(move => move.status === "blocked")
        && sends.some(send => send.to === "owner:seat-base" && send.kind === "alert");
      return starts >= (repeat ? 2 : 1) || refused;
    }, `${mode}: a model turn or a refusal`, () => output);
    const blocked = moves.some(move => move.status === "blocked");
    if (repeat) {
      const starts = read(log).trim().split(/\n/);
      check(`${mode}: first contract starts at its base`, starts[0] === firstBase);
      check(`${mode}: first contract produces a commit`, !!firstCommit && firstCommit !== firstBase);
      check(`${mode}: second contract on same card starts at newer base`, starts.length === 2 && starts[1] === base && base !== firstBase);
      check(`${mode}: seat advances and no card blocks`, git(seat, "rev-parse", "HEAD") === base && !blocked);
      const refs = git(repo, "for-each-ref", "--format=%(objectname)", "refs/heads/harvest");
      if (mode === "repeat") check("repeat: integrated first slice needs no harvest ref", refs === "");
      else {
        check("repeat-diverged: first slice is preserved", !!firstCommit && refs.split(/\n/).includes(firstCommit));
        check("repeat-diverged: assigner receives preservation notice", sends.some(send => send.to === "owner:seat-base" && send.text?.includes("saved unharvested seat commits")));
      }
      if (starts.length !== 2) console.log(output);
    } else if (mode === "no-card" || mode === "not-seat") {
      const reason = mode === "no-card" ? "no card bound to this wake" : "not in its seat worktree";
      const head = git(mode === "not-seat" ? repo : seat, "rev-parse", "HEAD");
      const alerts = sends.filter(send => send.to === "owner:seat-base" && send.kind === "alert");
      check(`${mode}: runner refuses before CLI starts`, blocked && !read(log));
      check(`${mode}: one alert names reason, card, base and head`, alerts.length === 1
        && [reason, "#15745", base, head].every(value => alerts[0].text.includes(value)));
      check(`${mode}: blocked note matches alert`, moves.some(move => move.status === "blocked"
        && move.id === 15745 && move.note === alerts[0]?.text));
    } else if (mode === "remote-dirty" || mode === "remote-diverged" || mode === "remote-offline") {
      const reason = mode === "remote-dirty" ? "dirty" : mode === "remote-offline" ? "could not fetch origin default branch" : "unmerged seat commits";
      check(`${mode}: blocks before CLI starts`, blocked && !read(log));
      check(`${mode}: alert names refusal reason`, sends.some(send => send.to === "owner:seat-base"
        && send.kind === "alert" && send.text.includes(reason)));
      check(`${mode}: blocked note names refusal reason`, moves.some(move => move.status === "blocked" && move.note.includes(reason)));
      check(`${mode}: original tip retained`, git(seat, "rev-parse", "HEAD") === tip);
      check(`${mode}: no harvest/reset fallback`, git(repo, "for-each-ref", "--format=%(refname)", "refs/heads/harvest") === "");
      if (mode === "remote-dirty") check("remote-dirty: unfinished file retained", read(join(seat, "unfinished.txt")) === "keep me\n");
    } else if (mode === "missing") {
      check("missing: blocks before a model turn", blocked && !read(log));
      check("missing: refusal reports the fetch attempt", moves.some(move => move.status === "blocked" && move.note?.includes("git fetch origin was tried")));
      check("missing: assigner receives fetch refusal", sends.some(send => send.to === "owner:seat-base" && send.text?.includes("git fetch origin was tried")));
      check("missing: origin was fetched before refusal", !!git(seat, "for-each-ref", "--format=%(objectname)", "refs/remotes/origin/main"));
      check("missing: seat retains its tip", git(seat, "rev-parse", "HEAD") === tip);
    } else if (mode === "dirty") {
      check("dirty seat blocks before a model turn", blocked && !read(log));
      check("dirty seat retains its tip and work", git(seat, "rev-parse", "HEAD") === tip && read(join(seat, "unfinished.txt")) === "keep me\n");
    } else {
      check(`${mode}: model starts at contract base`, read(log).trim() === base);
      check(`${mode}: seat branch advanced to base`, git(seat, "rev-parse", "HEAD") === base);
      check(`${mode}: no blocked card`, !blocked);
      if (mode.startsWith("remote")) check(`${mode}: runner uses fast-forward`, output.includes("fast-forwarded to contract base"));
      if (mode === "merged" || mode.startsWith("remote")) check(`${mode}: merged head needs no harvest ref`, git(repo, "for-each-ref", "--format=%(refname)", "refs/heads/harvest") === "");
      else {
        check("unharvested tip is preserved", git(repo, "for-each-ref", "--format=%(objectname)", "refs/heads/harvest/15745") === tip);
        check("assigner receives preservation notice", sends.some(send => send.to === "owner:seat-base" && send.text?.includes("saved unharvested seat commits")));
      }
    }
    if (!read(log) && !blocked) console.log(output);
  } finally {
    await stopRunner(runner);
    hub.closeAllConnections();
    await new Promise(resolve => hub.close(resolve));
  }
}

try {
  const brief = seatRules({ session: "codex:demo", turnDir: "/work", proj: "demo" });
  check("brief: runner aligns the branch and seats cannot reset it by hand",
    brief.includes("runner has already aligned your seat branch")
    && /Never `git reset`, `rebase` or `checkout` your seat branch yourself/.test(brief));
  await alignmentGuardScenarios();
  await scenario("no-card");
  await scenario("not-seat");
  await scenario("repeat");
  await scenario("repeat-diverged");
  await scenario("merged");
  await scenario("diverged");
  await scenario("dirty");
  await scenario("remote");
  await scenario("remote-known");
  await scenario("remote-trunk");
  await scenario("remote-ancestor");
  await scenario("remote-offline");
  await scenario("remote-dirty");
  await scenario("remote-diverged");
  await scenario("missing");
} finally {
  rmSync(root, { recursive: true, force: true });
}
console.log(`${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
