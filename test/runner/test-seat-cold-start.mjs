// #17932: a message sent while an idle seat's runner is down must wake that seat on its next cold start.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { drillEnv } from "../drill-env.mjs";
import { killRunner, spawnRunner } from "../lib/runner-process.mjs";
import { startTestHub } from "../lib/test-hub.mjs";
import { eventually } from "../lib/waits.mjs";

const project = "cold-start-drill", session = `codex:${project}`, sender = `host:${project}`;
const out = resolve(".agent-bus-out");
mkdirSync(out, { recursive: true });
const root = mkdtempSync(join(out, "cold-start-"));
const home = join(root, "home"), work = join(root, "work"), bin = join(root, "bin"), turnsFile = join(root, "turns.jsonl");
for (const dir of [work, bin, join(home, ".agent-bus")]) mkdirSync(dir, { recursive: true });
writeFileSync(join(bin, "codex"), `#!${process.execPath}
import * as fs from "node:fs";
const prompt = fs.readFileSync(${JSON.stringify(join(home, ".agent-bus", `turn-codex-${project}.txt`))}, "utf8");
fs.appendFileSync(${JSON.stringify(turnsFile)}, JSON.stringify(prompt) + "\\n");
console.log("The drill seat read its whole prompt, checked each message it carried and recorded all of them for the cold start regression.");
console.log("The recorded prompt is what the suite reads afterwards to see which messages reached the seat. Nothing else remains in this turn.");
`, { mode: 0o755 });

const hub = await startTestHub({ env: { RELAY_STORE: "json" } });
const send = body => fetch(`${hub.base}/send`, { method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ from: sender, project, ...body }) }).then(r => r.json());
const turns = () => existsSync(turnsFile) ? readFileSync(turnsFile, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
const saw = text => turns().filter(prompt => prompt.includes("NEW BUS MESSAGE") && prompt.includes(text)).length;

function start() {
  const runner = spawnRunner(["bin/crew-runner.mjs", "codex", work], {
    cwd: resolve("."), stdio: ["ignore", "pipe", "pipe"],
    env: drillEnv({ HOME: home, PATH: `${bin}:${process.env.PATH}`, RELAY_URL: hub.base, RELAY_PROJECT: project, RELAY_AGENT: "codex",
      CREW_KICKOFF: "finish kickoff", TRANTOR_NO_WORKTREE: "1", TRANTOR_NO_UPDATE_CHECK: "1", TRANTOR_NO_KEYCHAIN: "1",
      TRANTOR_NO_DESKTOP_NOTIFY: "1", TRANTOR_SECRETS_BACKEND: "file" }),
  });
  runner.output = "";
  for (const stream of [runner.stdout, runner.stderr]) stream.on("data", chunk => { runner.output += chunk; });
  return runner;
}
const idle = runner => eventually(() => {
  if (runner.exitCode !== null) throw new Error(runner.output.slice(-800));
  return runner.output.includes("long-polling the bus as");
}, "the runner to reach its poll");

let runner;
try {
  await send({ to: session, text: "older than this seat" });
  runner = start();
  await idle(runner);
  await send({ to: session, text: "first-contract-marker" });
  await eventually(() => saw("first-contract-marker"), "the first contract to run");
  await eventually(() => /parked — waiting for the next message/.test(runner.output), "the seat to go idle again");
  assert.equal(saw("older than this seat"), 0, "a new seat starts at the hub's newest message");
  await killRunner(runner);
  await send({ to: session, text: "sent-while-down-marker" });
  runner = start();
  await idle(runner);
  // Sent after the start: once this one ran, the earlier one had its chance.
  await send({ to: session, text: "sent-after-start-marker" });
  await eventually(() => saw("sent-after-start-marker"), "the contract sent after the start to run");
  assert.equal(saw("sent-while-down-marker"), 1, `the message sent while the runner was down wakes the seat once\n${runner.output.slice(-1500)}`);
  assert.equal(saw("first-contract-marker"), 1, "finished work does not run again");
  await killRunner(runner);

  // Idle from its first start: nothing was ever queued, the position still has to survive.
  runner = start();
  await idle(runner);
  await killRunner(runner);
  await send({ to: session, text: "second-time-down-marker" });
  runner = start();
  await eventually(() => saw("second-time-down-marker"), "the message sent during the second stop to run");
  console.log("PASS a message sent while the runner was down wakes the seat after a cold start");
} finally {
  await killRunner(runner);
  await hub.stop();
  rmSync(root, { recursive: true, force: true });
}
