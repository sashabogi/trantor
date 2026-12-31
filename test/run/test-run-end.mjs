#!/usr/bin/env node
// #18253: however a job ends, on either machine, nothing it started is left, and two jobs do not meet.
import assert from "node:assert/strict";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { gone, runWorld, stayer } from "../lib/run-world.mjs";
import { eventually } from "../lib/waits.mjs";

const sh = text => ["--", "sh", "-c", text];
const STAY = ["--", process.execPath, "stay.mjs"];

async function allGone(world) {
  await gone(await world.pidIn("job.pid"));
  await gone(await world.pidIn("left.pid"));
}

for (const machine of ["buildbox", "here"]) {
  const on = ["--machine", machine];
  const started = async (t, args = STAY) => {
    const world = runWorld(t);
    stayer(world);
    const job = world.start([...on, ...args]);
    await world.pidIn("job.pid");
    return { world, job };
  };

  test(`${machine}: a command that ends leaves nothing behind`, async t => {
    const { world, job } = await started(t, [...STAY, "leave"]);
    assert.equal((await job.done).code, 4);
    await allGone(world);
  });

  test(`${machine}: the time limit ends everything and says so`, async t => {
    const { world, job } = await started(t, ["--timeout", "2s", ...STAY]);
    const got = await job.done;
    assert.equal(got.code, 124);
    assert.match(got.err, /stopped after 2s, the time limit/);
    await allGone(world);
  });

  test(`${machine}: Ctrl+C ends everything before the command returns`, async t => {
    const { world, job } = await started(t);
    job.child.kill("SIGINT");
    const got = await job.done;
    assert.equal(got.code, 130);
    assert.match(got.err, /stopped, nothing is left running on/);
    await allGone(world);
  });

  test(`${machine}: a caller that was killed outright takes the job with it`, async t => {
    const { world, job } = await started(t);
    job.child.kill("SIGKILL");
    await allGone(world);
  });

  test(`${machine}: a job ends although its runner was killed`, async t => {
    const { world, job } = await started(t);
    process.kill(await world.pidIn("runner.pid"), "SIGKILL");
    await allGone(world);
    assert.equal((await job.done).code, 255);
  });

  test(`${machine}: a job waits for a free slot and says so`, async t => {
    const world = runWorld(t, { slots: 1 });
    const home = machine === "here" ? "here" : "there";
    world.put(`${home}/.agent-bus/heavy-gate/slot-0.json`, JSON.stringify({ pid: process.pid, startedAt: 1 }));
    const job = world.start([...on, "--timeout", "1s", ...sh("echo ran")]);
    await eventually(() => /waiting for a free slot, 1 heavy job is running/.test(job.seen.err), "the line about the slot");
    await new Promise(done => setTimeout(done, 1200));
    assert.equal(job.seen.out, "");
    rmSync(world.at(home, ".agent-bus/heavy-gate/slot-0.json"));
    const got = await job.done;
    assert.deepEqual([got.code, got.out], [0, "ran\n"], "waiting does not count against the time limit");
    assert.equal(world.has(`${home}/.agent-bus/heavy-gate/slot-0.json`), false);
  });
}

test("a lost connection ends the job there and is reported here", async t => {
  const world = runWorld(t);
  stayer(world);
  const job = world.start(STAY);
  await world.pidIn("job.pid");
  const line = world.read("ssh.log").split("\n").find(one => one.includes("runner.mjs"));
  process.kill(Number(line.split(" ")[0]), "SIGKILL");
  const got = await job.done;
  assert.equal(got.code, 255);
  assert.match(got.err, /no answer from Build box any more/);
  await allGone(world);
});

test("two runs of one checkout take turns, each with its own files", async t => {
  const world = runWorld(t);
  world.put("project/which.txt", "first");
  const go = world.at("go");
  const wait = `echo up; while [ ! -f '${go}' ]; do sleep 0.1; done; cat which.txt; rm -f mine; touch mine`;
  const first = world.start(sh(wait));
  await eventually(() => first.seen.out.includes("up"), "the first run to start");
  world.put("project/which.txt", "second");
  const second = world.start(sh("cat which.txt; ls mine"));
  await eventually(() => /waiting for another run of this checkout/.test(second.seen.err), "the second run to wait");
  writeFileSync(go, "");
  assert.equal((await first.done).out, "up\nfirst");
  // #19113: without --get the first run's copy stays for the sweep's day, so its untracked
  // leftovers are still there; tracked files sync anew.
  assert.equal((await second.done).out, "secondmine\n");
});

test("a run copy stays for the next run; only the sweep (a day of no use) removes it", async t => {
  const world = runWorld(t);
  world.put("project/f.txt", "");
  const tree = () => join(world.folder(), "tree");
  // No --get: the copy stays (a later run or the sweep, a day of no use, removes it).
  const first = await world.start(sh("echo x > out.txt")).done;
  assert.equal(first.code, 0, first.err);
  assert.ok(existsSync(join(tree(), "out.txt")), "without --get the copy stays");
  // A mistyped --get keeps the copy and says so.
  const typo = await world.start(["--get", "out.tx", ...sh("true")]).done;
  assert.equal(typo.code, 1);
  assert.match(typo.err, /found nothing/);
  assert.ok(existsSync(tree()), "a name that came back missing keeps the copy");
  // Every --get back: the results travel — and the copy still stays, its packages and caches
  // serving the next run (#19274 G); the sweep, not the fetch, removes it.
  const got = await world.start(["--get", "out.txt", ...sh("echo x > out.txt")]).done;
  assert.equal(got.code, 0, got.err);
  assert.ok(existsSync(tree()), "the copy stays even after every --get file came back");
  const next = await world.start(sh("test -e out.txt && echo cache-kept || echo cache-GONE")).done;
  assert.equal(next.code, 0, next.err);
  assert.equal(next.out, "cache-kept\n", "the next run sees the previous copy's files");
});

test("Ctrl+C while waiting for the other run leaves that one alone", async t => {
  const world = runWorld(t);
  world.put("project/f", "");
  const go = world.at("go");
  const first = world.start(sh(`echo up; while [ ! -f '${go}' ]; do sleep 0.1; done; echo end`));
  await eventually(() => first.seen.out.includes("up"), "the first run to start");
  const second = world.start(sh("echo never"));
  await eventually(() => /waiting for another run/.test(second.seen.err), "the second run to wait");
  second.child.kill("SIGINT");
  const got = await second.done;
  assert.deepEqual([got.code, got.out], [130, ""]);
  writeFileSync(go, "");
  assert.deepEqual([(await first.done).code, first.seen.out], [0, "up\nend\n"]);
});

test("a reader that goes away ends the job", async t => {
  const world = runWorld(t);
  stayer(world);
  const job = world.start(STAY);
  await world.pidIn("job.pid");
  job.child.stdout.destroy();
  await allGone(world);
  assert.equal((await job.done).code, 141);
});
