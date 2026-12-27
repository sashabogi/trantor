import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import test from "node:test";
import { claimPersona, CLAIM_LIMIT } from "../../bin/crew/claim-persona.mjs";
import { account, enrollWorld, seatKey } from "../lib/enroll-world.mjs";
import { keyFile } from "../../lib/identity.mjs";

const options = w => ({ hub: w.hub.base, dir: w.seatBus, project: "demo", agent: "codex", log: () => {} });
const sampled = [1, 2, 4, 8, 16, 32, 64, 128, 256, 512];

async function hold(w, suffixes) {
  for (const n of suffixes) {
    assert.equal((await w.takeAsOwner(seatKey(`${n === 1 ? "codex" : `codex-${n}`}:demo`))).status, 200);
  }
}

test("growing search reaches 999 without requesting a four-digit service name", async t => {
  const w = await enrollWorld(t);
  await hold(w, sampled);
  const seat = await claimPersona(options(w));
  assert.equal(seat.persona, "codex-999");
  assert.equal(w.log.length, CLAIM_LIMIT);
  assert.deepEqual(readdirSync(join(w.seatBus, "personas/demo")), ["codex-999.json"]);
});

test("exhausted search explains --as and leaves no reservation or rejected key", async t => {
  const w = await enrollWorld(t);
  await hold(w, [...sampled, 999]);
  await assert.rejects(claimPersona(options(w)), /name search limit.*--as <name>/);
  assert.equal(w.log.length, CLAIM_LIMIT);
  assert.deepEqual(readdirSync(join(w.seatBus, "personas/demo")), []);
  assert.deepEqual(readdirSync(join(w.seatBus, "keys")), []);
});

test("local occupancy cannot push automatic enrollment past three digits", async t => {
  const w = await enrollWorld(t);
  const occupied = Array.from({ length: 999 }, (_, index) => index ? `codex-${index + 1}` : "codex");
  await assert.rejects(claimPersona({ ...options(w), occupied }), /--as <name>/);
  assert.equal(w.log.length, 0);
  assert.equal(existsSync(join(w.seatBus, "personas/demo/codex-1000.json")), false);
});

test("an explicit held name never advances even at the suffix boundary", async t => {
  const w = await enrollWorld(t);
  await hold(w, [999]);
  await assert.rejects(claimPersona({ ...options(w), name: "codex-999" }), /name-held.*--as <name>/);
  assert.equal(w.log.length, 1);
  assert.deepEqual(readdirSync(join(w.seatBus, "personas/demo")), []);
});

test("simultaneous claims in isolated accounts keep both accepted keys", async t => {
  const w = await enrollWorld(t);
  await hold(w, Array.from({ length: 40 }, (_, index) => index + 1));
  const module = new URL("../../bin/crew/claim-persona.mjs", import.meta.url).href;
  const buses = ["first", "second"].map(name => account(w.dir, name, { ownerIdentity: w.owner.name }, [w.owner]));
  const results = await Promise.all(buses.map(dir => new Promise((resolve, reject) => {
    const script = `import { claimPersona } from ${JSON.stringify(module)};
      const seat = await claimPersona({ ...${JSON.stringify({ ...options(w), dir })}, log: () => {} });
      console.log(JSON.stringify(seat));`;
    const child = spawn(process.execPath, ["--input-type=module", "--eval", script], {
      env: { ...process.env, AGENT_BUS_DIR: dir, TRANTOR_NO_KEYCHAIN: "1" },
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), 15000);
    let output = "", errors = "";
    child.stdout.on("data", chunk => output += chunk);
    child.stderr.on("data", chunk => errors += chunk);
    child.on("error", reject);
    child.on("close", code => {
      clearTimeout(timer);
      if (code !== 0) reject(new Error(errors || `claim exited ${code}`));
      else resolve(JSON.parse(output));
    });
  })));
  assert.notEqual(results[0].persona, results[1].persona);
  for (const [index, seat] of results.entries()) {
    const key = JSON.parse(readFileSync(keyFile(join(buses[index], "keys"), `${seat.persona}:demo`), "utf8"));
    assert.notEqual((await w.call(key, "GET", `/peer?session=${encodeURIComponent(key.name)}`)).status, 401);
  }
});
