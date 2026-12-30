// Naming through a fake agent CLI: a cut run resumes where it stopped, and an update names
// only the changed file. The fake CLI answers from the prompt itself and fails after N
// calls, so a "cut" is simply running out of answers mid-run.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { execFileSync } from "node:child_process";
import { makeMap, loadMap } from "../../lib/project-map/engine.mjs";

const ROOT = join(dirname(new URL(import.meta.url).pathname), "../..");

/** A tiny project and its own Trantor data home, both in fresh temp dirs. */
function home(t) {
  const root = mkdtempSync(join(tmpdir(), "map-make-"));
  mkdirSync(join(root, "server"), { recursive: true });
  mkdirSync(join(root, "lib"), { recursive: true });
  writeFileSync(join(root, "server/index.mjs"), 'import { help } from "../lib/util.mjs";\nexport const go = () => help();\n');
  writeFileSync(join(root, "lib/util.mjs"), "export function help() { return 1; }\n");
  const bus = mkdtempSync(join(tmpdir(), "map-bus-"));
  t.after(() => { rmSync(root, {recursive:true,force:true}); rmSync(bus, {recursive:true,force:true}); });
  return { root, env: { ...process.env, AGENT_BUS_DIR: bus } };
}

/** runCall factory: answers from the prompt; after `budget` calls it fails — the cut. */
function fakeCli(budget) {
  let left = budget;
  return async (prompt) => {
    if (left-- <= 0) return { ok: false, error: "cut: no answer", stdout: "" };
    if (prompt.startsWith("Describe this product")) return {ok:true,stdout:JSON.stringify({projectSummary:{sentences:[],missing:"The audience is not supplied."}})};
    const ids = [...prompt.matchAll(/## (?:part|file): (\S+)/g)].map((m) => m[1]);
    const parts = {}, files = {};
    for (const id of ids) {
      if (prompt.includes(`## part: ${id}`)) parts[id] = { name: `The ${id} crew`, short: "Groups the work.", summary: `Everything in ${id}, in plain words.` };
      else files[id] = { name: `The ${id.split("/").pop()} card`, short: "Does the supplied work.", summary: `What ${id} does, said plainly.` };
    }
    return { ok: true, stdout: JSON.stringify({ role: "assistant", content: JSON.stringify({ parts, files }) }) };
  };
}

test("a cut naming resumes where it stopped, and an update names only the changed file", async t => {
  const { root, env } = home(t);
  // four naming units (2 parts + 2 files), budget 1: the run is cut after the file batch
  const first = await makeMap({ root, project: "mapdemo", yes: true, withAgent: "kimi", env, runCall: fakeCli(1) });
  assert.ok(first.made);
  assert.ok(first.byModel);
  const map1 = loadMap("mapdemo", env);
  const namedUnits = map1.parts.filter((p) => /^The \w+ crew$/.test(p.name)).length +
    map1.files.filter((f) => f.name.endsWith(" card")).length;
  assert.equal(namedUnits, 2, "two files named before the part batch is cut");
  assert.ok(map1.missing.some((m) => /previous or fallback name/.test(m.why)), "cut-off names are admitted in missing");

  // resume with a full budget: everything is named; nothing already named is asked again
  let asked = 0;
  const counting = fakeCli(99);
  const resume = async (prompt) => { asked++; return counting(prompt); };
  const second = await makeMap({ root, project: "mapdemo", yes: true, withAgent: "kimi", env, runCall: resume });
  assert.ok(second.made);
  assert.equal(asked, 2, `the cut-off units and project summary are named, got ${asked}`);
  const map2 = loadMap("mapdemo", env);
  for (const p of map2.parts) {
    assert.ok(p.summary && p.short);
    assert.ok(p.changed <= p.files, `changed (${p.changed}) never above files (${p.files})`);
    assert.ok(p.short.length <= 70);
    assert.ok(Number.isInteger(p.short.length));
  }
  assert.equal(map2.files.find((f) => f.path === "lib/util.mjs").name, "The util.mjs card");

  // update: one file changes; only that file is named again
  const prompts = [];
  const naming = fakeCli(99);
  const recording = async (prompt) => {
    prompts.push(prompt);
    const result = await naming(prompt);
    result.stdout = result.stdout.replace("What server/index.mjs does, said plainly.", "Calls the helper and adds one to the result.");
    return result;
  };
  writeFileSync(join(root, "server/index.mjs"), 'import { help } from "../lib/util.mjs";\nexport const go = () => help() + 1;\n');
  const third = await makeMap({ root, project: "mapdemo", yes: true, withAgent: "kimi", env, runCall: recording });
  assert.ok(third.made);
  assert.equal(prompts.filter(p => p.includes("## file:")).length, 1);
  assert.ok(prompts.some(p => p.includes("## part: server")), "refreshes the changed part from its files");
  assert.doesNotMatch(prompts[0], /## file: lib\/util.mjs/);
  assert.ok(prompts[0].includes("## file: server/index.mjs"), "only the changed file is named");
});

test("without the operator's yes there is no model call at all", async t => {
  const { root, env } = home(t);
  let called = 0;
  const result = await makeMap({ root, project: "mapnoagent", yes: true, env, runCall: async () => { called++; return { ok: true, stdout: "{}" }; } });
  assert.ok(result.made);
  assert.equal(called, 0);
  assert.equal(result.byModel, false);
  const map = loadMap("mapnoagent", env);
  assert.ok(map.missing.some((m) => /map\.namer|--with/.test(m.why)));
});

test("the CLI smoke: trantor map show prints the map", async t => {
  const { root, env } = home(t);
  await makeMap({ root, project: "mapcli", yes: true, env });
  const out = execFileSync(process.execPath, [join(ROOT, "bin/map.mjs"), "show", "--project", "mapcli", "--json"], { cwd: root, env, encoding: "utf8", timeout: 10000 });
  const answer = JSON.parse(out);
  assert.equal(answer.state, "ready");
  assert.equal(answer.map.schema, "trantor/project-map@1");
  assert.equal(answer.map.project, "mapcli");
  assert.ok(answer.estimate === null || (Number.isFinite(answer.estimate.files) && Number.isFinite(answer.estimate.tokens)));
  assert.equal(answer.error, null);
  const missing = execFileSync(process.execPath, [join(ROOT, "bin/map.mjs"), "show", "--project", "nosuch", "--json"], { cwd: root, env, encoding: "utf8", timeout: 10000 });
  assert.equal(JSON.parse(missing).state, "none");
});

test("an agent-free update keeps descriptions and leaves changed files pending", async t => {
  const {root,env}=home(t);
  await makeMap({root,env,project:"keepnames",yes:true,withAgent:"kimi",runCall:fakeCli(99)});
  writeFileSync(join(root,"server/index.mjs"),'export const go = () => 10;\n');
  writeFileSync(join(root,"server/new.mjs"),'export const added = true;\n');
  const result=await makeMap({root,env,project:"keepnames",yes:true,runCall:()=>assert.fail("agent-free update")});
  assert.equal(result.map.files.find(f=>f.path==="server/index.mjs").name,"The index.mjs card");
  assert.ok(result.map.missing.some(m=>m.why.includes("server/index.mjs changed")));
  assert.ok(result.map.missing.some(m=>m.why.includes("server/new.mjs") && m.why.includes("fallback")));
  const prompts=[];
  const answer=fakeCli(99);
  await makeMap({root,env,project:"keepnames",yes:true,withAgent:"kimi",runCall:p=>{prompts.push(p);return answer(p);}});
  const files=prompts.filter(p=>p.includes("## file:"));
  assert.equal(files.length,1);
  assert.match(files[0],/## file: server\/index.mjs/);
  assert.match(files[0],/## file: server\/new.mjs/);
  assert.doesNotMatch(files[0],/## file: lib\/util.mjs/);
});

test("the first map needs approval even when a naming agent was selected", async t => {
  const {root,env}=home(t);
  const result=await makeMap({root,env,project:"approval",withAgent:"codex",runCall:()=>assert.fail("no approval")});
  assert.equal(result.made,false);
  assert.equal(result.reason,"not-approved");
});

test("map.names auto exposes the chosen available plan in the engine estimate",async t=>{
  const {root,env}=home(t);
  writeFileSync(join(env.AGENT_BUS_DIR,"config.json"),JSON.stringify({map:{names:"auto"}}));
  const row=(provider,usedPct)=>({provider,ok:true,ageMs:1,windows:[{usedPct}]});
  const result=await makeMap({root,env,project:"autonames",yes:true,
    capacity:{budgets:{providers:[row("kimi",40),row("codex",20)]}},runCall:fakeCli(99)});
  assert.equal(result.estimate.with,"codex");
  assert.match(result.estimate.plan,/ChatGPT/);
  assert.ok(result.estimate.tokens>10000);
});
