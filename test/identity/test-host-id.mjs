#!/usr/bin/env node
// #19113 (A of #19274, as the #19281 look ordered): the machine id is the COMPUTER's, exactly what
// 0.18.304 gives — no account suffix on fresh installs; that naming change is a change of its own.
// Two accounts on one computer share the id (and the beat's host field), and the machine keeper
// merges their slots by that host (test/hub/test-machine-keeper.mjs covers the merge).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

const probe = home => spawnSync(process.execPath, ["--input-type=module", "-e",
  `process.env.HOME = ${JSON.stringify(home)};
   const { hostId } = await import(${JSON.stringify(join(ROOT, "lib/project.mjs"))});
   console.log(hostId());`], { encoding: "utf8" });

test("a fresh home's machine-id is the computer's own name, written once and reused", () => {
  const home = mkdtempSync(join(tmpdir(), "trantor-host-id-a-"));
  const first = probe(home);
  assert.equal(first.status, 0, first.stderr);
  const id = first.stdout.trim();
  assert.ok(id && id.length <= 60, `a plain host id: ${id}`);
  // The id is written down and reused: a second run in the same home answers the same name.
  const again = probe(home);
  assert.equal(again.status, 0, again.stderr);
  assert.equal(again.stdout.trim(), id);
  assert.equal(readFileSync(join(home, ".agent-bus", "machine-id"), "utf8").trim(), id);
  // And a different account on the same computer (another fresh home) gets the same computer id —
  // the keeper tells the two accounts apart by the machine label, merging their slots by the host.
  const secondHome = mkdtempSync(join(tmpdir(), "trantor-host-id-a2-"));
  const second = probe(secondHome);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(second.stdout.trim(), id, "two accounts on one computer share the computer id");
});

test("RELAY_HOST_ID still wins and is not rewritten", () => {
  const home = mkdtempSync(join(tmpdir(), "trantor-host-id-b-"));
  const r = spawnSync(process.execPath, ["--input-type=module", "-e",
    `process.env.HOME = ${JSON.stringify(home)}; process.env.RELAY_HOST_ID = "attic-host";
     const { hostId } = await import(${JSON.stringify(join(ROOT, "lib/project.mjs"))});
     console.log(hostId());`], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), "attic-host");
  assert.throws(() => readFileSync(join(home, ".agent-bus", "machine-id"), "utf8"));
});

test("machine self answers what 0.18.304 answered: platform on the health probe, no host field", async () => {
  const { machineSelf } = await import("../../lib/machines.mjs");
  const self = machineSelf({});
  assert.ok(self.machine, "names the machine");
  assert.ok(!("host" in self.health), "no host field on the self probe (the runner's heartbeat adds one)");
  assert.equal(self.health.platform, process.platform, "the platform field is back, exactly the 0.18.304 output (#19284 finding 1)");
  assert.equal(self.health.machine, self.machine);
});
