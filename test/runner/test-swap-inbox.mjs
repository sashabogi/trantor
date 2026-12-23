import assert from "node:assert/strict";
import http from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { drillEnv } from "../drill-env.mjs";
import { killRunner, spawnRunner } from "../lib/runner-process.mjs";
import { whileRunning } from "../lib/drill-waits.mjs";

const root = resolve(".agent-bus-out");
mkdirSync(root, { recursive: true });
const project = "swap-inbox-drill";
const session = `codex-20:${project}`;
const oldText = "contract: carried-work-marker";
const correction = "Ignore the carried-work-marker contract; it was reassigned to another seat. Stand down.";
const readTurns = file => existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];

async function drill(wake, failPoll = false) {
  const home = mkdtempSync(join(root, "swap-inbox-"));
  const bus = join(home, ".agent-bus");
  const bin = join(home, "bin");
  mkdirSync(bus); mkdirSync(bin);
  // The runner's output scrubbers call bare node; macOS installs it outside /usr/bin.
  symlinkSync(process.execPath, join(bin, "node"));
  const turns = join(home, "turns.jsonl");
  const stage = join(home, "stage");
  const pending = join(bus, `pending-codex-20-${project}.json`);
  const old = { id: 10, from: `orch:${project}`, to: session, project, text: oldText };
  const messages = wake === null ? [] : [{ ...old, id: 11, text: correction, wake }];
  let polls = 0;
  let releaseFailedPoll;
  const hub = http.createServer((req, res) => {
    req.resume();
    const url = new URL(req.url, "http://localhost");
    const reply = body => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    if (url.pathname === "/poll") {
      polls++;
      if (failPoll && polls === 1) {
        releaseFailedPoll = () => { res.writeHead(503); res.end(JSON.stringify({ error: "temporarily unavailable" })); };
        return;
      }
      const since = Number(url.searchParams.get("since"));
      const fresh = messages.filter(message => message.id > since);
      return setTimeout(20).then(() => reply({ messages: fresh, cursor: fresh.at(-1)?.id || since }));
    }
    if (url.pathname === "/inbox") return reply({ messages, cursor: messages.at(-1)?.id || old.id });
    if (url.pathname === "/lessons") return reply({ lessons: [] });
    if (url.pathname === "/peer") return reply({ deliveredUpTo: 0 });
    return reply({ ok: true });
  });
  await new Promise(resolveListen => hub.listen(0, "127.0.0.1", resolveListen));
  writeFileSync(join(bin, "codex"), `#!${process.execPath}
import * as fs from 'node:fs';
import { owed, owes } from "../lib/seat-file.mjs";
const prompt = fs.readFileSync(${JSON.stringify(join(bus, `turn-codex-20-${project}.txt`))}, 'utf8');
fs.appendFileSync(${JSON.stringify(turns)}, JSON.stringify(prompt) + '\\n');
console.log('The isolated replacement read the complete handoff and recorded its result for the runner regression. No further action remains in this turn.');
`, { mode: 0o755 });
  const runner = spawnRunner(["bin/crew-runner.mjs", "codex-swap-test", home], {
    cwd: resolve("."), stdio: ["ignore", "pipe", "pipe"],
    env: drillEnv({ HOME: home, PATH: `${bin}:/usr/bin:/bin`, RELAY_URL: `http://127.0.0.1:${hub.address().port}`,
      RELAY_PROJECT: project, CREW_SWAP_STAGE: stage, CREW_SWAP_LABEL: "codex-swap-test", CREW_SWAP_AGENT: "codex",
      TRANTOR_NO_UPDATE_CHECK: "1", TRANTOR_NO_KEYCHAIN: "1", TRANTOR_SECRETS_BACKEND: "file" }),
  });
  let output = "";
  runner.stdout.on("data", chunk => { output += chunk; });
  runner.stderr.on("data", chunk => { output += chunk; });
  const until = (check, what) => whileRunning(runner, check, what, () => output);
  try {
    await until(() => existsSync(`${stage}.ready`), "the staged runner to be ready");
    writeFileSync(pending, JSON.stringify({ wake: [old], bcast: [], seen: [] }));
    writeFileSync(`${stage}.release`, JSON.stringify({ agent: "codex", persona: "codex-20", cursor: old.id }));
    if (failPoll) {
      await until(() => !!releaseFailedPoll, "the first poll");
      assert.equal(readTurns(turns).length, 0, "no CLI starts before inbox refresh completes");
      releaseFailedPoll();
      await until(() => output.includes("hub unreachable"), "the runner to see the outage");
      assert.equal(readTurns(turns).length, 0, "failed refresh must not release stale work");
      assert.equal(owed(pending).wake[0].id, old.id, "outage preserves the owed contract");
    }
    await until(() => readTurns(turns).some(prompt => prompt.includes(oldText)), "the turn with the carried work");
    const work = readTurns(turns).find(prompt => prompt.includes(oldText));
    if (wake !== null) assert.ok(work.includes(correction), "first work prompt includes the newer reassignment");
    const first = readTurns(turns)[0];
    assert.ok(first.includes(oldText), "first CLI turn receives the durable handoff, without an earlier kickoff");
    assert.ok(polls >= (failPoll ? 2 : 1), "inbox is refreshed before carried work runs");
    await until(() => !owes(pending), "the handoff to be consumed");
    assert.equal(readTurns(turns).length, 1, "handoff and correction share one turn");
    console.log(`PASS swap inbox: ${wake === null ? "unchanged contract" : wake ? "direct correction" : "context correction"}${failPoll ? " after outage" : ""}`);
  } finally {
    await killRunner(runner);
    hub.closeAllConnections();
    await new Promise(resolveClose => hub.close(resolveClose));
    rmSync(home, { recursive: true, force: true });
  }
}

await drill(true);
await drill(false);
await drill(null);
await drill(true, true);
