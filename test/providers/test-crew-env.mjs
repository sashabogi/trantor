#!/usr/bin/env node
// Crew env files are sourced in priority order so seats spend the intended provider key.
// Run a real shell: a reversed list once let the Scrooge fallback override the crew key.
import { execSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withEnvFiles } from "../../lib/project.mjs";
import { drillEnv } from "../drill-env.mjs";
import { runInNewContext } from "node:vm";
import { parseEnvFile } from "../../lib/provider-keys.mjs";
import { runnerPersona } from "../../lib/persona.mjs";

let pass = 0, fail = 0;
const ok = (n, c, e = "") => { if (c) { pass++; console.log(`  ✓ ${n}`); } else { fail++; console.log(`  ✗ ${n}${e ? " — " + e : ""}`); } };
const dir = mkdtempSync(join(tmpdir(), "trantor-crewenv-"));
const crew = join(dir, "crew.env"), scrooge = join(dir, "scrooge.env");
writeFileSync(crew, "DEEPSEEK_API_KEY=CREW_KEY\nCREW_ONLY=yes\n");
writeFileSync(scrooge, "DEEPSEEK_API_KEY=SCROOGE_KEY\nSCROOGE_ONLY=yes\n");
// The child env is pinned (#6108): a seat shell (and the runner itself) exports DEEPSEEK_API_KEY,
// and the "no files" case asserts the variable is UNSET — inheriting the host's key made the
// assertion test the runner instead of the sourcing order. The drill varies these names itself.
const childEnv = drillEnv();
for (const k of ["DEEPSEEK_API_KEY", "CREW_ONLY", "SCROOGE_ONLY"]) delete childEnv[k];
const runFor = (v, files) => execSync(withEnvFiles(`printf '%s' "$${v}"`, files), { shell: "/bin/bash", encoding: "utf8", env: childEnv }).trim();

console.log("# crew seat env precedence");

// Files are passed in PRIORITY order: crew layer first.
const both = [crew, scrooge];
ok("the CREW layer wins over Scrooge's for a shared key name",
  runFor("DEEPSEEK_API_KEY", both) === "CREW_KEY", runFor("DEEPSEEK_API_KEY", both));
ok("…and a key only Scrooge has still comes through (fallback, not replacement)",
  runFor("SCROOGE_ONLY", both) === "yes");
ok("…and a key only the crew has comes through too",
  runFor("CREW_ONLY", both) === "yes");

// The single-file cases must not depend on ordering at all.
ok("with only the crew layer, the crew key is used", runFor("DEEPSEEK_API_KEY", [crew]) === "CREW_KEY");
ok("with only Scrooge's file, its key is used (the documented fallback)",
  runFor("DEEPSEEK_API_KEY", [scrooge]) === "SCROOGE_KEY");
ok("no files at all leaves the variable unset rather than erroring",
  runFor("DEEPSEEK_API_KEY", []) === "");

// The mechanism itself: highest priority is prepended FIRST so it EXECUTES LAST.
const built = withEnvFiles("CMD", both);
ok("the highest-priority file is sourced LAST in the built command",
  built.indexOf(scrooge) < built.indexOf(crew), built);
ok("the command itself stays at the end", built.trim().endsWith("CMD"));
ok("withEnvFiles does not mutate the caller's array", both[0] === crew && both[1] === scrooge);

// Execute the runner's startup and spawn-list code, with an isolated home and no live services.
// Keep OC_DB's real expression so moving the env load below it cannot silently pass this drill.
const runner = readFileSync(new URL("../../bin/crew-runner.mjs", import.meta.url), "utf8");
const startup = runner.slice(runner.indexOf("const RUNNER_ARGV ="), runner.indexOf("const DIR ="));
const database = runner.match(/^const OC_DB = .*;$/m)[0];
const envList = runner.match(/^  const envs = .*;$/m)[0];
ok("seat env is loaded before project/worktree paths and OC_DB are computed",
  startup.includes("Object.assign(process.env, parseEnvFile(SEAT_ENV_FILE))") &&
  runner.indexOf("const DIR =") < runner.indexOf(database));
const bus = join(dir, ".agent-bus");
mkdirSync(join(bus, "seat-env"), { recursive: true });
const globalEnv = join(bus, ".env");
writeFileSync(globalEnv, "PATH=/crew/bin\nXDG_DATA_HOME=/crew/data\nCREW_ONLY=yes\n");
writeFileSync(join(bus, "seat-env", "glm-9.env"),
  '# trial seat\nexport PATH="/trial/bin:/usr/bin:/bin"\nXDG_DATA_HOME="/trial/data"\n');
const probe = async (persona) => {
  const env = { PATH: "/inherited/bin", XDG_DATA_HOME: "/inherited/data", CREW_PERSONA: persona };
  return runInNewContext(`(async () => {
    ${startup}
    ${database}
    ${envList}
    return { env: process.env, db: OC_DB, files: envs };
  })()`, {
    process: { argv: ["node", "crew-runner.mjs", "glm"], env },
    join, homedir: () => dir, parseEnvFile, runnerPersona, existsSync,
    installedVersion: () => "test", awaitSwapRelease: async () => {}, cli: { env: scrooge },
  });
};
const trial = await probe("glm-9");
ok("startup loads the persona's PATH over inherited env", trial.env.PATH === "/trial/bin:/usr/bin:/bin");
ok("startup loads XDG_DATA_HOME", trial.env.XDG_DATA_HOME === "/trial/data");
ok("OC_DB uses the seat's data home", trial.db === "/trial/data/opencode/opencode.db");
ok("spawned PATH wins over the crew layer", runFor("PATH", trial.files) === trial.env.PATH);
ok("spawned XDG_DATA_HOME agrees with OC_DB", runFor("XDG_DATA_HOME", trial.files) === "/trial/data");
ok("seat env keeps crew-only fallback values", runFor("CREW_ONLY", trial.files) === "yes");
const other = await probe("glm-10");
ok("another persona keeps its inherited startup env",
  other.env.PATH === "/inherited/bin" && other.env.XDG_DATA_HOME === "/inherited/data");
ok("another persona keeps its original OC_DB", other.db === "/inherited/data/opencode/opencode.db");
ok("another persona's spawned command still uses the crew layer",
  runFor("PATH", other.files) === "/crew/bin" && runFor("XDG_DATA_HOME", other.files) === "/crew/data");
ok("missing seat file leaves the command byte-identical",
  withEnvFiles("CMD", other.files) === withEnvFiles("CMD", [globalEnv, scrooge]));
rmSync(globalEnv);
rmSync(scrooge);
const empty = await probe("glm-10");
ok("no env files leaves the command byte-identical", withEnvFiles("CMD", empty.files) === "CMD");
rmSync(dir, { recursive: true, force: true });

console.log(`\n${fail === 0 ? "✅" : "❌"} crew env: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
