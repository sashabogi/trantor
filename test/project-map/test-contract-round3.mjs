// Round-3 contract tests: a naming run killed in the middle goes on (no unit asked twice),
// secrets are masked before they reach the naming CLI, two makes at once refuse politely,
// and a --background make survives its starter and leaves no process behind.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { spawn } from "node:child_process";
import { makeMap, loadMap, loadState, acquireLock, statusInfo } from "../../lib/project-map/engine.mjs";

const ROOT = join(dirname(new URL(import.meta.url).pathname), "../..");

/** A tiny project and its own Trantor data home, both in fresh temp dirs. */
function home() {
  const root = mkdtempSync(join(tmpdir(), "map-r3-"));
  mkdirSync(join(root, "server"), { recursive: true });
  mkdirSync(join(root, "lib"), { recursive: true });
  writeFileSync(join(root, "server/index.mjs"), 'import { help } from "../lib/util.mjs";\nexport const go = () => help();\n');
  writeFileSync(join(root, "lib/util.mjs"), "export function help() { return 1; }\n");
  const bus = mkdtempSync(join(tmpdir(), "map-r3-bus-"));
  return { root, env: { ...process.env, AGENT_BUS_DIR: bus, RELAY_URL: "http://127.0.0.1:9", TRANTOR_NO_KEYCHAIN: "1" } };
}

/** A fake naming CLI that answers from the prompt: names each unit it is shown. */
function answer(prompt) {
  if (prompt.startsWith("Describe this product")) return { ok: true, stdout: JSON.stringify({ role: "assistant", content: JSON.stringify({ projectSummary: { sentences: [], missing: "The sample does not identify its intended users." } }) }) };
  const ids = [...prompt.matchAll(/## (?:part|file): (\S+)/g)].map((m) => m[1]);
  const parts = {}, files = {};
  for (const id of ids) {
    const short = id === "server" ? "The part that answers requests." : id === "lib" ? "Small helpers the server uses." : `What ${id.split("/").pop()} does, plainly.`;
    if (prompt.includes(`## part: ${id}`)) parts[id] = { name: `The ${id} crew`, short, summary: `Everything in ${id}, in plain words.` };
    else files[id] = { name: `The ${id.split("/").pop()} card`, short, summary: `What ${id} does, said plainly.` };
  }
  return { ok: true, stdout: JSON.stringify({ role: "assistant", content: JSON.stringify({ parts, files }) }) };
}
const idsOf = (prompt) => [...prompt.matchAll(/## (?:part|file): (\S+)/g)].map((m) => m[1]);

test("a naming run killed in the middle goes on; no unit is asked twice", async () => {
  const { root, env } = home();
  let calls = 0;
  const first = [];
  await assert.rejects(() => makeMap({
    root, project: "killdemo", yes: true, withAgent: "kimi", env, concurrency: 1,
    runCall: async (prompt) => {
      calls++;
      first.push(prompt);
      if (calls === 2) throw new Error("killed: the process is gone mid-run");
      return answer(prompt);
    },
  }));
  const second = [];
  const done = await makeMap({
    root, project: "killdemo", yes: true, withAgent: "kimi", env, concurrency: 1,
    runCall: async (prompt) => { second.push(prompt); return answer(prompt); },
  });
  assert.ok(done.made);
  assert.equal(first.length, 2, "one prompt answered, one in flight when the kill landed");
  assert.equal(second.length, 2, "the resume asks the unfinished parts and project summary");
  assert.equal(second.filter(p => p.startsWith("Describe this product")).length, 1);
  const finished = idsOf(first[0]);
  assert.equal(finished.length, 2, "the answered prompt names both files in one small-project batch");
  assert.deepEqual(second.flatMap(idsOf).filter((id) => finished.includes(id)), [], "the finished unit is not asked again");
  const all = [...finished, ...second.flatMap(idsOf)];
  assert.equal(new Set(all).size, 4, "both files and both parts are each described at most once");
  const map = loadMap("killdemo", env);
  for (const p of map.parts) assert.ok(p.summary && p.short);
  assert.ok(!map.missing.some((m) => /kept their fallback names/.test(m.why)), "after the resume every name is written by the model");
});

test("secrets are masked in what the naming CLI receives", async () => {
  const { root, env } = home();
  const KEY = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
  writeFileSync(join(root, "server", "config.mjs"),
    `// the server's cloud settings, padded so this is the part's biggest file\n// line\n// line\n// line\n// line\n// line\n// line\nexport const aws = "${KEY}";\n`);
  const prompts = [];
  const result = await makeMap({
    root, project: "maskdemo", yes: true, withAgent: "kimi", env, concurrency: 1,
    runCall: async (prompt) => { prompts.push(prompt); return answer(prompt); },
  });
  assert.ok(result.made);
  const all = prompts.join("\n");
  assert.ok(!all.includes(KEY), "the raw secret never reaches the naming CLI");
  assert.ok(all.includes("«hidden»"), "the mask marker stands where the secret was");
});

test("two makes at once: one runs, the other is told so", () => {
  const { env } = home();
  const release = acquireLock("twodem", env);
  assert.ok(release, "the first make gets the lock");
  assert.equal(acquireLock("twodem", env), null, "the second make is told one is already running");
  release();
  const after = acquireLock("twodem", env);
  assert.ok(after, "after the first finishes, another make may run");
  after();
});

test("a lock left by a run whose process died is taken back", async () => {
  const { env } = home();
  const dir = join(env.AGENT_BUS_DIR, "maps", "staledemo");
  mkdirSync(dir, { recursive: true });
  const lock = join(dir, "update.lock");
  // a live pid still refuses
  const holder = spawn(process.execPath, ["-e", "setTimeout(()=>{},30000)"]);
  try {
    writeFileSync(lock, String(holder.pid));
    assert.equal(acquireLock("staledemo", env), null, "a lock held by a live process is respected");
  } finally {
    holder.kill("SIGKILL");
    await new Promise((resolve) => holder.on("close", resolve));
  }
  // once that process is gone, the lock no longer reads as making and the next make takes it back
  writeFileSync(lock, String(holder.pid));
  assert.notEqual(statusInfo("staledemo", { env }).state, "making", "a dead run's lock no longer reads as making");
  const release = acquireLock("staledemo", env);
  assert.ok(release, "a lock whose process is gone is taken back");
  assert.match(loadState("staledemo", env)?.error || "", /stopped before it finished/);
  release();
  assert.equal(statusInfo("staledemo", { env }).state, "none", "once the lock is freed the project has no map run");
  // an empty lock may be a writer between open and pid-write: held for a grace window,
  // stale once that has passed
  writeFileSync(lock, "");
  assert.equal(acquireLock("staledemo", env), null, "a fresh empty lock is treated as held");
  const aged = (Date.now() - 60_000) / 1000;
  utimesSync(lock, aged, aged);
  const release2 = acquireLock("staledemo", env);
  assert.ok(release2, "an empty lock past the grace window is stale and taken back");
  release2();
});

test("three takers racing for a stale lock: exactly one takes it", async () => {
  const { env } = home();
  const dir = join(env.AGENT_BUS_DIR, "maps", "racedemo");
  mkdirSync(dir, { recursive: true });
  const lock = join(dir, "update.lock");
  const engine = join(ROOT, "lib/project-map/engine.mjs");
  const attempt = () => new Promise((resolve) => {
    const p = spawn(process.execPath, ["-e",
      `import(${JSON.stringify(engine)}).then((m) => { const r = m.acquireLock("racedemo", process.env); console.log(r ? "got" : "miss"); if (r) setTimeout(() => { r(); }, 300); })`],
      { env, stdio: ["ignore", "pipe", "ignore"] });
    let so = "";
    p.stdout.on("data", (d) => { so += d; });
    p.on("close", () => resolve(so.trim()));
  });
  for (let round = 0; round < 5; round++) {
    writeFileSync(lock, "999999"); // a pid that is certainly gone
    const outcomes = await Promise.all([attempt(), attempt(), attempt()]);
    assert.equal(outcomes.filter((x) => x === "got").length, 1, `round ${round}: exactly one of three racing takers wins`);
    assert.ok(!existsSync(lock), "the winner released the lock");
  }
});

test("map make --background goes on without the starter and leaves no process behind", async () => {
  const { root, env } = home();
  const bus = env.AGENT_BUS_DIR;
  writeFileSync(join(bus, "config.json"), JSON.stringify({ projects: { bgdemo: { map: { namer: "kimi" } } } }));
  const bin = mkdtempSync(join(tmpdir(), "map-r3-fake-bin-"));
  writeFileSync(join(bin, "kimi"), `#!${process.execPath}
(async () => {
let prompt = "";
for await (const chunk of process.stdin) prompt += chunk;
await new Promise(resolve => setTimeout(resolve, 2000));
console.log((${answer.toString()})(prompt).stdout);
})();
`, { mode: 0o755 });
  const runEnv = { ...env, PATH: `${bin}:${process.env.PATH}` };
  const starter = spawn(process.execPath, [join(ROOT, "bin/map.mjs"), "make", "--project", "bgdemo", "--yes", "--background", "--json"],
    { cwd: root, env: runEnv, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  starter.stdout.on("data", (d) => { out += d; });
  await new Promise((resolve) => starter.on("close", resolve));
  assert.deepEqual(JSON.parse(out), { started: true });
  const lockFile = join(bus, "maps", "bgdemo", "update.lock");
  const mapFile = join(bus, "maps", "bgdemo", "map.json");
  let pid = null;
  for (let i = 0; i < 100 && pid === null; i++) {
    await new Promise((r) => setTimeout(r, 50));
    try { pid = parseInt(readFileSync(lockFile, "utf8"), 10); } catch {}
  }
  assert.ok(Number.isInteger(pid) && pid > 0, "the background run takes the lock");
  assert.doesNotThrow(() => process.kill(pid, 0), "the run goes on after the starter is gone");
  for (let i = 0; i < 100 && !existsSync(mapFile); i++) await new Promise((r) => setTimeout(r, 100));
  assert.ok(existsSync(mapFile), "the map is written in the background");
  const made = JSON.parse(readFileSync(mapFile, "utf8"));
  assert.equal(made.files.length, 2, "both source files were actually scanned");
  assert.ok(made.files.every(file => file.summary && file.short), "the real response form names both files");
  for (let i = 0; i < 100 && existsSync(lockFile); i++) await new Promise((r) => setTimeout(r, 100));
  assert.ok(!existsSync(lockFile), "the lock is released at the end");
  assert.ok(JSON.parse(readFileSync(join(dirname(mapFile),"naming-state.json"),"utf8")).projectSummary.missing.includes("The sample does not identify its intended users."),"the completed summary answer is decoded too");
  await new Promise((r) => setTimeout(r, 500));
  assert.throws(() => process.kill(pid, 0), "no process is left behind");
});

test("map show during a first make answers no fresh quote (no rescan per poll)", async () => {
  const { root, env } = home();
  const bus = env.AGENT_BUS_DIR;
  mkdirSync(join(bus, "maps", "makingdemo"), { recursive: true });
  const holder = spawn(process.execPath, ["-e", "setTimeout(()=>{},30000)"]);
  try {
    writeFileSync(join(bus, "maps", "makingdemo", "update.lock"), String(holder.pid));
    const out = await new Promise((resolve, reject) => {
      const p = spawn(process.execPath, [join(ROOT, "bin/map.mjs"), "show", "--project", "makingdemo", "--json"],
        { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
      let so = "";
      p.stdout.on("data", (d) => { so += d; });
      p.on("close", (code) => (code === 0 ? resolve(so) : reject(new Error(`show exited ${code}`))));
    });
    const answer = JSON.parse(out);
    assert.equal(answer.state, "making", "the live lock reads as a map in progress");
    assert.equal(answer.estimate, null, "a first map has no stored quote yet and show does not rescan for one");
  } finally {
    holder.kill("SIGKILL");
    await new Promise((resolve) => holder.on("close", resolve));
  }
});
