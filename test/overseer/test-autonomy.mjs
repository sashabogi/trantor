#!/usr/bin/env node
// Autonomy drills. These matter more than most: the file decides whether Trantor is allowed to
// push to a remote on its own, so every safe default and every dependency between dials is
// asserted rather than assumed.
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const dir = mkdtempSync(join(tmpdir(), "trantor-autonomy-"));
mkdirSync(join(dir, "bus"), { recursive: true });
process.env.AGENT_BUS_DIR = join(dir, "bus");

const { loadAutonomy, resolveAutonomy, setAutonomy, mayAct, DEFAULTS, AUTONOMY_PATH } =
  await import("../../lib/autonomy.mjs");

let pass = 0, fail = 0;
const ok = (n, c, x = "") => { if (c) { pass++; console.log(`  ✓ ${n}`); } else { fail++; console.log(`  ✗ ${n}${x ? " — " + x : ""}`); } };

console.log("# trantor autonomy drills");

// The run may itself sit in a seat or an orchestrator, so the two names are cleared unless a case sets them.
const run = (args, env = {}) => spawnSync(process.execPath, [fileURLToPath(new URL("../../bin/autonomy.mjs", import.meta.url)), ...args],
  { encoding: "utf8", env: { ...process.env, TRANTOR_ORCH: "", TRANTOR_SEAT: "", RELAY_URL: "http://127.0.0.1:1", ...env }, timeout: 20000 });

console.log("\nA fresh install does nothing on its own:");
{
  const a = resolveAutonomy("trantor");
  ok("it will not commit", a.commit === false);
  ok("it will not push", a.push === false);
  ok("it will not deploy", a.deploy === false);
  ok("the operator's harness still asks before acting", a.harness === "prompt");
  ok("it does not carry a seats dial — the overseer owns that, on the hub", !("seats" in a));
  ok("…but replacing a dead seat is allowed, which loses nothing", a.swapDeadSeat === true);
}

console.log("\nThe dials depend on each other, and the dependency is enforced on READ:");
{
  // A hand-edited file is the case that matters — the UI would refuse to produce this state.
  writeFileSync(AUTONOMY_PATH(), JSON.stringify({
    defaults: { ...DEFAULTS, commit: false, push: true, deploy: true },
  }));
  const a = resolveAutonomy("trantor");
  ok("push is refused when commit is off (you cannot push what you never committed)", a.push === false);
  ok("deploy falls with it", a.deploy === false);
}

console.log("\nA project overrides the defaults without changing them:");
{
  writeFileSync(AUTONOMY_PATH(), JSON.stringify({ defaults: { ...DEFAULTS }, projects: {} }));
  setAutonomy("trantor", { commit: true, push: true, harness: "bypass" });
  const mine = resolveAutonomy("trantor");
  const other = resolveAutonomy("example-project-a");
  ok("the named project takes the override", mine.commit === true && mine.push === true);
  ok("…including the harness dial", mine.harness === "bypass");
  ok("every other project is untouched", other.commit === false && other.harness === "prompt");
}

console.log("\nmayAct is the single gate every autonomous action asks:");
{
  ok("commit is allowed where it was turned on", mayAct("commit", "trantor") === true);
  ok("…and refused where it was not", mayAct("commit", "example-project-a") === false);
  ok("an unknown action is refused rather than allowed", mayAct("rm -rf", "trantor") === false);
}

console.log("\nAn agent started outside Trantor is refused unless the dial says otherwise (#18106):");
{
  writeFileSync(AUTONOMY_PATH(), JSON.stringify({ defaults: {}, projects: { trantor: { directAgents: "warn" } } }));
  ok("the default is block", resolveAutonomy("example-project-a").directAgents === "block");
  ok("a project can say warn", resolveAutonomy("trantor").directAgents === "warn");
  setAutonomy(null, { directAgents: "allow" });
  ok("the defaults can say allow, and a project still wins", resolveAutonomy("example-project-a").directAgents === "allow"
    && resolveAutonomy("trantor").directAgents === "warn");
  setAutonomy("trantor", { directAgents: "off" });
  ok("any other value means block", resolveAutonomy("trantor").directAgents === "block");

  const cli = (...args) => run([...args, "--global"]);
  ok("set and get from the CLI", cli("set", "directAgents", "warn").status === 0 && cli("get", "directAgents").stdout.trim() === "warn");
  const bad = cli("set", "directAgents", "off");
  ok("the CLI refuses another value", bad.status === 1 && bad.stderr.includes("block|warn|allow"), bad.stderr);
  ok("show lists it", /directAgents\s+warn/.test(cli("show").stdout.replace(/\x1b\[[0-9;]*m/g, "")));
}

console.log("\nOnly the operator loosens directAgents, not an orchestrator or a seat (#18106):");
{
  const refusal = "Only the operator can loosen this, in Settings, Autonomy and permissions.";
  for (const env of [{ TRANTOR_ORCH: "demo" }, { TRANTOR_SEAT: "demo" }]) {
    const who = Object.keys(env)[0];
    for (const value of ["warn", "allow"]) {
      for (const scope of [["--global"], ["--project", "demo"]]) {
        writeFileSync(AUTONOMY_PATH(), JSON.stringify({ defaults: {}, projects: {} }));
        const res = run(["set", "directAgents", value, ...scope], env);
        ok(`${who}: ${value} ${scope[0]} is refused and nothing changes`,
          res.status === 1 && res.stderr.trim() === refusal && resolveAutonomy("demo").directAgents === "block",
          `status ${res.status} ${res.stdout}${res.stderr}`);
      }
    }
    setAutonomy("demo", { directAgents: "allow" });
    const back = run(["set", "directAgents", "block", "--project", "demo"], env);
    ok(`${who}: block is still allowed`, back.status === 0 && resolveAutonomy("demo").directAgents === "block", back.stderr);
    const other = run(["set", "harness", "bypass", "--global"], env);
    ok(`${who}: the other dials are unchanged`, other.status === 0 && resolveAutonomy("demo").harness === "bypass", other.stderr);
  }
}

console.log("\nA corrupt file grants nothing:");
{
  writeFileSync(AUTONOMY_PATH(), "{ this is not json");
  const a = resolveAutonomy("trantor");
  ok("it falls back to the safe defaults instead of throwing", a.commit === false && a.push === false);
  ok("…and loading it still returns a usable shape", loadAutonomy().defaults.commit === false);
}

console.log(`\n${fail === 0 ? "✅" : "❌"} autonomy: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
