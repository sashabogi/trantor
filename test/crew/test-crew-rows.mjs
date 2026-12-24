#!/usr/bin/env node
// #17989: crew-windows.txt is read, changed and written by many commands at once; none may lose a row of another.
import "../isolate-bus.mjs";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { ended } from "../lib/waits.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/, "");
const dir = mkdtempSync(join(tmpdir(), "crew-rows-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const start = code => spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: "inherit" });
const from = path => JSON.stringify(join(ROOT, path));

test("five commands write at once and every row stays", async () => {
  const file = join(dir, "crew-windows.txt"), state = `import { recordState, dropState } from ${from("bin/crew/state.mjs")}; const ctx = { statePath: ${JSON.stringify(file)} };`;
  const seats = ["a", "b", "c"].map(name => start(`${state} for (let i = 0; i < 100; i++) recordState(ctx, "${name}", "herdr", "s" + i, "W:" + i);`));
  const mover = start(`${state} import { pointOrchestratorTo } from ${from("lib/helper-handoff.mjs")};
    for (let i = 0; i < 150; i++) pointOrchestratorTo(i % 2 ? "p1" : "p2", { project: "lead", from: i % 2 ? "p2" : "p1", bus: ${JSON.stringify(dir)} });`);
  const pruner = start(`import { pruneDeadSeatRows } from ${from("lib/seat-retirement.mjs")};
    for (let i = 0; i < 100; i++) { ${state.split(";").at(-2)}; const { recordState } = await import(${from("bin/crew/state.mjs")}); recordState(ctx, "gone", "herdr", "x", "W:x"); pruneDeadSeatRows({ path: ${JSON.stringify(file)}, project: "gone", removePersona: "x" }); }`);
  assert.deepEqual(await Promise.all([...seats, mover, pruner].map(ended)), [0, 0, 0, 0, 0]);
  const rows = readFileSync(file, "utf8").trim().split("\n").map(line => line.split("\t"));
  for (const name of ["a", "b", "c"]) assert.equal(rows.filter(row => row[0] === name).length, 100, name);
  assert.equal(rows.filter(row => row[0] === "lead").length, 1);
  assert.equal(rows.filter(row => row[0] === "gone").length, 0);
  assert.deepEqual(readdirSync(dir), ["crew-windows.txt"], "no lock and no half-written file is left");
});

test("a lock whose holder died is taken over, one whose holder lives is waited for", async () => {
  const { withFileLock } = await import("../../lib/file-lock.mjs");
  const file = join(dir, "data");
  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  writeFileSync(`${file}.lock`, JSON.stringify({ pid: dead, start: "", id: "gone" }));
  assert.equal(withFileLock(file, () => "in"), "in");

  const holder = spawn(process.execPath, ["--input-type=module", "-e", `import { withFileLock } from ${from("lib/file-lock.mjs")}; import { writeSync } from "node:fs";
    withFileLock(${JSON.stringify(file)}, () => { writeSync(1, "held\\n"); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 700); writeSync(1, "done\\n"); });`], { stdio: ["ignore", "pipe", "inherit"] });
  let said = "";
  await new Promise(resolve => holder.stdout.on("data", data => { said += data; if (said.includes("held")) resolve(); }));
  const began = Date.now();
  withFileLock(file, () => {});
  assert.ok(Date.now() - began >= 300, "it waited for the holder");
  await ended(holder);
  assert.throws(() => withFileLock(file, () => { throw new Error("inside"); }), /inside/);
  assert.equal(withFileLock(file, () => "again"), "again", "an error inside gives the lock back");
});
