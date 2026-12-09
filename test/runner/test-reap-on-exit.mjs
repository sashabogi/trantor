// #14850: test-ask leaked its crew runner (tt-ask-NlTc5C, 19.5h on a dead hub) because the drill
// killed it only on its success path. reapOnExit must reap the child however the drill ends.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

const drillEnvUrl = new URL("../drill-env.mjs", import.meta.url).href;
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

// A drill stand-in: spawns a long-lived child, prints its pid, then ends the given way.
function drill(ending) {
  const body = `
    import { spawn } from "node:child_process";
    import { reapOnExit } from ${JSON.stringify(drillEnvUrl)};
    const child = reapOnExit(spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" }));
    console.log(child.pid);
    ${ending}
  `;
  return spawn(process.execPath, ["--input-type=module", "-e", body], { stdio: ["ignore", "pipe", "ignore"] });
}

async function childPid(proc) {
  let out = "";
  proc.stdout.on("data", chunk => { out += chunk; });
  for (let i = 0; i < 100 && !/\n/.test(out); i++) await sleep(50);
  return Number(out.trim());
}
const exited = proc => new Promise(r => proc.exitCode !== null || proc.signalCode !== null ? r() : proc.on("exit", r));

let passed = 0;
const pids = [];
try {
  for (const [label, ending, poke] of [
    ["an uncaught throw mid-drill", `setTimeout(() => { throw new Error("until() timed out"); }, 200);`, null],
    ["a SIGTERM from the suite", `setInterval(() => {}, 1000);`, "SIGTERM"],
    ["a normal exit", `setTimeout(() => process.exit(0), 200);`, null],
  ]) {
    const proc = drill(ending);
    const pid = await childPid(proc);
    pids.push(pid);
    assert.ok(pid > 0 && alive(pid), `${label}: the child started`);
    if (poke) proc.kill(poke);
    await exited(proc);
    for (let i = 0; i < 40 && alive(pid); i++) await sleep(50);
    assert.equal(alive(pid), false, `${label}: the drill's child must not outlive it`);
    passed++;
    console.log(`ok ${passed} - ${label} reaps the spawned runner`);
  }
  console.log(`1..${passed}`);
} finally {
  for (const pid of pids) if (alive(pid)) process.kill(pid, "SIGKILL");
}
