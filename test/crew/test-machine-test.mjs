// #18303: trantor machine test — fake hub, SSH and seat. The real IO in lib/machine-test/real.mjs
// is a thin shell around ssh/spawn/signed HTTP; every behaviour that matters is decided here
// against injected fakes, exactly as the production caller wires them. The remote scripts
// themselves are exercised for real in /bin/sh in test-machine-test-sh.mjs.
import assert from "node:assert/strict";
import { cleanupScript, commitProbe, locateScript, machineTest, contractText, startFailure } from "../../lib/machine-test/run.mjs";

const SHA = "a".repeat(40);
const START = "b".repeat(40);
const ROUTE = "agents@machine.example";
const SEAT = "codex-7";
const BRANCH = `seat/${SEAT}`;
let checks = 0;
const ok = label => console.log(`ok ${++checks} - ${label}`);

function clock(start = 0) {
  let t = start;
  return { now: () => t, pause: async ms => { t += ms; } };
}

// One -z porcelain record for a worktree on `branch` at `head`: every field NUL-terminated.
const porcelain = (path, branch, head) => `worktree ${path}\0HEAD ${head}\0branch refs/heads/${branch}\0\0`;

// Answers the ssh probes of a full run: the seat worktree at START, one test commit at SHA,
// a clean stop. `overrides` lets a test change one answer.
const fullRunScript = (overrides = {}) => command => {
  if (command.includes("worktree list --porcelain")) return overrides.listed ?? porcelain(`/home/op/.agent-bus/worktrees/trantor/${SEAT}`, BRANCH, START);
  if (command.includes("rev-parse HEAD")) return overrides.head ?? `${START}\n`;
  if (command.includes("rev-list --count")) return overrides.probe ?? `1\n${SHA}`;
  if (command.includes("worktree remove")) return overrides.cleanup ?? "TRANTOR_CLEANED";
  return "";
};

// A scripted machine. `script(command)` returns a string (stdout) or throws; the special answer
// undefined means "empty stdout, no error". `fakeTime: false` keeps the real clock so abort-latency
// tests can measure wall time.
function fakeIo({ script = () => "", peers = async () => [], up, send = async () => ({ ok: true }), down = async () => ({ ok: true }), signal, limitMs = 600_000, fakeTime = true } = {}) {
  const calls = { ssh: [], peers: 0, up: 0, send: 0, down: 0 };
  const emitted = [];
  const time = clock();
  const io = {
    calls, emitted,
    emit: line => emitted.push(line),
    registry: () => ({ ssh: ROUTE }),
    checkout: () => "/home/op/development/trantor",
    peers: async project => { calls.peers += 1; return peers(project); },
    up: async args => { calls.up += 1; return up ? up(args) : { ok: true, seat: SEAT }; },
    send: async msg => { calls.send += 1; return send(msg); },
    down: async (route, project, seat) => { calls.down += 1; assert.equal(route, ROUTE); assert.equal(project, "trantor"); assert.equal(seat, SEAT); return down(); },
    ssh: async (route, command) => { assert.equal(route, ROUTE); calls.ssh.push(command); return script(command); },
    signal,
    limitMs,
  };
  if (fakeTime) Object.assign(io, time);
  return io;
}

const run = (io, overrides = {}) => machineTest({ label: "buildbox", project: "trantor", agent: "codex", ...overrides }, io);
const finalLine = io => io.emitted.at(-1);
const states = io => io.emitted.filter(line => line.state).map(line => line.state);

// 1. an unknown agent is refused before anything starts
{
  const io = fakeIo();
  const result = await run(io, { agent: "gpt" });
  assert.equal(result.ok, false);
  assert.match(result.reason, /not an agent/);
  assert.match(result.next, /claude.*codex.*kimi/s);
  assert.equal(io.calls.up, 0);
  assert.deepEqual(states(io), ["starting"]);
  assert.equal(finalLine(io), result);
  ok("unknown agent refused before anything starts");
}

// 2. a machine that is not in the registry is refused
{
  const io = fakeIo();
  io.registry = () => null;
  const result = await run(io);
  assert.equal(result.ok, false);
  assert.match(result.reason, /not in the machine registry/);
  assert.equal(io.calls.up, 0);
  assert.equal(io.calls.ssh.length, 0);
  ok("unknown machine label refused before anything starts");
}

// 3. an unknown project is refused
{
  const io = fakeIo();
  io.checkout = () => "";
  const result = await run(io, { project: "nope" });
  assert.equal(result.ok, false);
  assert.match(result.reason, /not a known project/);
  assert.equal(io.calls.up, 0);
  ok("unknown project refused before anything starts");
}

// 4. the scripts never smuggle $HOME inside single quotes and never count HEAD..branch
{
  const probe = commitProbe(`/home/op/.agent-bus/worktrees/trantor/${SEAT}`, BRANCH, START);
  const cleanup = cleanupScript(`/home/op/.agent-bus/worktrees/trantor/${SEAT}`, BRANCH, START);
  assert.ok(!locateScript("trantor").includes("'$HOME"), "locate expands $HOME at runtime");
  assert.match(probe, new RegExp(`${START}\\.\\.`), "the count compares against the pre-contract start commit");
  assert.ok(!probe.includes("HEAD.."), "never HEAD..branch: in the seat worktree that is always 0");
  assert.match(cleanup, new RegExp(`${START}\\.\\.`), "cleanup counts against the start commit too");
  ok("scripts expand $HOME and count from the captured start commit");
}

// 5. an offline leftover seat from an earlier run does not block this one
{
  const io = fakeIo({ script: fullRunScript(), peers: async () => [{ session: "kimi-3:trantor", online: false, machine: "buildbox" }] });
  const result = await run(io);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(io.calls.up, 1);
  ok("offline seats from earlier runs are not mistaken for this one");
}

// 6. a machine that does not answer fails in the starting state (up carries the ssh error)
{
  const io = fakeIo({ up: async () => ({ ok: false, reason: "ssh agents@machine.example timed out" }) });
  const result = await run(io);
  assert.equal(result.ok, false);
  assert.match(result.reason, /machine does not answer/);
  assert.match(result.next, /SSH access/);
  assert.deepEqual(states(io), ["starting", "stopping"]);
  ok("machine does not answer maps to its plain reason");
}

// 7. start-failure reason buckets
{
  const cases = [
    ["No checkout for trantor on this machine. Clone it into the configured projects folder first.", /no checkout:/, /Clone the project/],
    ["codex is not logged in (run trantor provider login)", /signed out:/, /Sign the agent in/],
    ["claim: the agent is signed out", /signed out:/, /Sign the agent in/],
  ];
  for (const [reason, rPattern, nPattern] of cases) {
    const mapped = startFailure(reason);
    assert.match(mapped.reason, rPattern);
    assert.match(mapped.next, nPattern);
  }
  assert.match(startFailure("some brand new failure").next, /Fix the reason above/);
  ok("start failures map into the four plain buckets");
}

// 8. a start answer without a usable seat name is a refusal
{
  const io = fakeIo({ up: async () => ({ ok: true }) });
  const result = await run(io);
  assert.equal(result.ok, false);
  assert.match(result.reason, /no usable seat/);
  assert.equal(io.calls.send, 0, "no contract to an unnamed seat");
  ok("a start answer without a seat name refuses before the contract");
}

// 9. a refused start still reports a clean slate (nothing to stop)
{
  const io = fakeIo({ up: async () => ({ ok: false, reason: "No checkout for trantor on this machine. Clone it into the configured projects folder first." }) });
  const result = await run(io);
  assert.equal(result.ok, false);
  assert.match(result.reason, /no checkout:/);
  assert.equal(result.stopped, true, "nothing started, nothing running");
  assert.equal(io.calls.down, 0, "no down without a live seat");
  ok("no-checkout start failure stops nothing and says so");
}

// 10. the happy path: seat name from up, worktree found, start read before the contract,
// commit read back over ssh, seat stopped, branch and worktree removed
{
  const sent = [];
  const io = fakeIo({ script: fullRunScript(), send: async msg => { sent.push(msg); return { ok: true }; } });
  const result = await run(io);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.commit, SHA);
  assert.equal(result.branch, BRANCH);
  assert.equal(result.stopped, true);
  assert.equal(result.reason, "");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, `${SEAT}:trantor`);
  assert.match(sent[0].text, /Contract \(machine test\)/);
  assert.match(sent[0].text, /\.agent-bus-out\//);
  assert.equal(sent[0].text, contractText("trantor"));
  assert.deepEqual(states(io), ["starting", "working", "stopping"]);
  assert.equal(io.calls.down, 1);
  const sshCalls = io.calls.ssh;
  const locateAt = sshCalls.findIndex(c => c.includes("worktree list --porcelain"));
  assert.ok(locateAt >= 0, "worktree located over ssh");
  const headAt = sshCalls.findIndex(c => c.includes("rev-parse HEAD"));
  assert.ok(headAt > locateAt, "start commit read after the worktree is found");
  assert.ok(io.calls.send > 0, "contract sent");
  const cleanup = sshCalls.find(c => c.includes("worktree remove"));
  assert(cleanup, "cleanup ran");
  assert.match(cleanup, new RegExp(`branch -D '${BRANCH}'`));
  assert.equal(finalLine(io), result, "the last line is the final result");
  ok("happy path: contract, commit over ssh, down, cleanup, ok true");
}

// 11. the start commit is read BEFORE the contract reaches the seat
{
  let sendSeen = false;
  const io = fakeIo({
    script: command => {
      if (command.includes("worktree list --porcelain") || command.includes("rev-parse HEAD")) {
        assert.ok(!sendSeen, "start captured before the contract is out");
        return fullRunScript()(command);
      }
      return fullRunScript()(command);
    },
    send: async msg => { sendSeen = true; return { ok: true }; },
  });
  const result = await run(io);
  assert.equal(result.ok, true, JSON.stringify(result));
  ok("the start commit is captured before the seat gets its work");
}

// 12. the seat never commits: the limit lands, the seat is still stopped
{
  const io = fakeIo({ script: fullRunScript({ probe: "0\n" }), limitMs: 12_000 });
  const result = await run(io);
  assert.equal(result.ok, false);
  assert.match(result.reason, /did not commit in time/);
  assert.equal(result.commit, "");
  assert.equal(result.stopped, true);
  assert.equal(io.calls.down, 1, "the seat is stopped in every case");
  assert(!io.calls.ssh.some(c => c.includes("worktree remove")), "no cleanup without a commit");
  ok("time limit: did not commit in time, seat still stopped");
}

// 13. an interrupted test still stops the seat
{
  const controller = new AbortController();
  let probes = 0;
  const io = fakeIo({
    signal: controller.signal,
    script: command => {
      if (command.includes("rev-list --count")) { probes += 1; controller.abort(); return ""; }
      return fullRunScript()(command);
    },
  });
  const result = await run(io);
  assert.equal(result.ok, false);
  assert.match(result.reason, /interrupted/);
  assert.equal(io.calls.down, 1);
  assert.equal(result.stopped, true);
  ok("Ctrl+C/Ctrl+\\: interrupt stops the seat");
}

// 14. a seat that stays on the bus is not stopped and says why
{
  const io = fakeIo({ script: fullRunScript() });
  io.peers = async () => io.calls.down ? [{ session: `${SEAT}:trantor`, online: true, machine: "buildbox" }] : [];
  const result = await run(io);
  assert.equal(result.ok, false);
  assert.equal(result.stopped, false);
  assert.match(result.reason, /did not stop: it is still on the bus/);
  ok("stop failure: still on the bus is reported plainly");
}

// 15. a leftover process on the machine is not stopped
{
  const io = fakeIo({ script: command => (command.includes("pgrep") ? "4242\n" : fullRunScript()(command)) });
  const result = await run(io);
  assert.equal(result.ok, false);
  assert.equal(result.stopped, false);
  assert.match(result.reason, /process is still running/);
  assert.equal(io.calls.down, 1);
  const proc = io.calls.ssh.find(c => c.includes("pgrep"));
  assert.match(proc, /codex-7\( \|\$\)/, "the pgrep pattern is anchored so codex-7 never matches codex-75");
  ok("a live process after down is reported plainly");
}

// 16. extra commits on the branch keep the branch and worktree
{
  const io = fakeIo({ script: fullRunScript({ cleanup: "TRANTOR_KEPT count=2 dirty=1" }) });
  const result = await run(io);
  assert.equal(result.ok, true);
  const stopping = io.emitted.find(line => line.state === "stopping");
  assert.match(stopping.cleanup, /^kept /);
  ok("branch with more than the test commit is kept and named");
}

// 17. the worktree never appearing after a successful start is a plain failure, and the seat stops
{
  const io = fakeIo({ script: () => "" });
  const result = await run(io);
  assert.equal(result.ok, false);
  assert.match(result.reason, /worktree never appeared/);
  assert.equal(io.calls.send, 0, "no contract without a worktree");
  assert.equal(io.calls.down, 1, "the seat is still stopped");
  ok("a seat without a worktree is stopped and named");
}

// 18. the full run is one JSON line per state plus the final line
{
  const io = fakeIo({ script: fullRunScript() });
  await run(io);
  for (const line of io.emitted) {
    const round = JSON.parse(JSON.stringify(line));
    assert.deepEqual(round, line, "every line is plain JSON");
  }
  const last = finalLine(io);
  for (const key of ["ok", "commit", "branch", "stopped", "reason", "next"]) assert(key in last, `final line has ${key}`);
  assert([true, false].includes(last.ok), "ok is a boolean");
  ok("protocol: one JSON line per state, final line carries the full schema");
}

// 19. SIGTERM during starting: the slow start is ended, the seat it already named is stopped,
// and the verdict lands in a fraction of the app's 60s kill window
{
  const controller = new AbortController();
  const downed = [];
  const io = fakeIo({ signal: controller.signal, fakeTime: false });
  io.up = () => new Promise(resolve => {
    const timer = setTimeout(() => resolve({ ok: true, seat: SEAT }), 60_000);
    controller.signal.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve({ ok: false, aborted: true, reason: "the start was aborted", seat: SEAT });
    }, { once: true });
  });
  io.down = async (route, project, seat) => { downed.push(seat); return { ok: true }; };
  const t0 = Date.now();
  setTimeout(() => controller.abort(), 150);
  const result = await run(io);
  const elapsed = Date.now() - t0;
  assert.equal(result.ok, false);
  assert.match(result.reason, /interrupted/);
  assert.equal(result.stopped, true);
  assert.deepEqual(downed, [SEAT], "the seat that came up was stopped");
  assert.ok(elapsed < 5_000, `signal to last JSON line in ${elapsed}ms, far under the 50s budget`);
  ok("SIGTERM during starting: start ended, named seat stopped, verdict fast");
}

// 20. SIGTERM during starting before any seat was named: nothing is invented, the verdict says
// what could not be confirmed and how to fix it
{
  const controller = new AbortController();
  const downed = [];
  const io = fakeIo({ signal: controller.signal, fakeTime: false });
  io.up = () => new Promise(resolve => {
    const timer = setTimeout(() => resolve({ ok: true, seat: SEAT }), 60_000);
    controller.signal.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve({ ok: false, aborted: true, reason: "the start was aborted" });
    }, { once: true });
  });
  io.down = async (route, project, seat) => { downed.push(seat); return { ok: true }; };
  const t0 = Date.now();
  setTimeout(() => controller.abort(), 150);
  const result = await run(io);
  const elapsed = Date.now() - t0;
  assert.equal(result.ok, false);
  assert.match(result.reason, /interrupted/);
  assert.match(result.next, /leftover seat/);
  assert.equal(result.stopped, false, "a seat that was never named cannot be confirmed stopped");
  assert.equal(downed.length, 0, "nothing stopped by a made-up name");
  assert.ok(elapsed < 5_000, `signal to last JSON line in ${elapsed}ms`);
  ok("SIGTERM during starting, unnamed: unconfirmed, said plainly, verdict fast");
}

// 21. SIGTERM during working: the slow commit probe ends promptly, the seat is stopped, cleanup
// is named as skipped, and the verdict lands fast
{
  const controller = new AbortController();
  const io = fakeIo({ signal: controller.signal, fakeTime: false, script: fullRunScript({ probe: "" }) });
  io.ssh = async (route, command) => {
    if (command.includes("rev-list --count")) {
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 60_000);
        controller.signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
      });
      return "";
    }
    return fullRunScript({ probe: "" })(command);
  };
  const t0 = Date.now();
  setTimeout(() => controller.abort(), 200);
  const result = await run(io);
  const elapsed = Date.now() - t0;
  assert.equal(result.ok, false);
  assert.match(result.reason, /interrupted/);
  assert.equal(result.stopped, true);
  assert.equal(io.calls.down, 1, "the seat is stopped in every case");
  const stopping = io.emitted.find(line => line.state === "stopping");
  assert.match(stopping.cleanup, /skipped \(interrupted\)/);
  assert.ok(elapsed < 8_000, `signal to last JSON line in ${elapsed}ms`);
  ok("SIGTERM during working: probe ends, seat stopped, cleanup skipped by name, verdict fast");
}

console.log(`1..${checks}`);
