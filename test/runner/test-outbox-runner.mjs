#!/usr/bin/env node
// The real runner against a hub that takes a message but whose answer gets lost.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { drillEnv, reapOnExit } from "../drill-env.mjs";
import { ended, eventually } from "../lib/waits.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/, "");
const OUT = join(ROOT, ".agent-bus-out");
const LEAD = "owner@laptop";

async function drill(t, { project, exit, lose, wakes = 1 }) {
  mkdirSync(OUT, { recursive: true });
  const root = mkdtempSync(join(OUT, "outbox-runner-"));
  const home = join(root, "home"), repo = join(root, "repo"), bin = join(root, "bin");
  for (const dir of [join(home, ".agent-bus"), repo, bin]) mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  execFileSync("git", ["-c", "user.name=d", "-c", "user.email=d@d", "commit", "-q", "--allow-empty", "-m", "init"], { cwd: repo });
  writeFileSync(join(bin, "codex"), `#!/bin/sh
if grep -q "NEW BUS MESSAGE" "$HOME/.agent-bus/turn-codex-${project}.txt"; then
  echo "the work is in the file and the check ran green on it" ; date >> "${repo}/work.txt"
  n=$(cat "$HOME/turns" 2>/dev/null || echo 0); echo $((n+1)) > "$HOME/turns"
  while [ "$n" -ge 1 ] && [ ! -f "$HOME/go" ] && [ -d "$HOME" ]; do sleep 0.2; done
  exit ${exit}
fi
echo "ready and waiting for the first message from the lead"
`, { mode: 0o755 });
  if (wakes === 1) writeFileSync(join(home, "go"), "");   // otherwise the second turn runs until the test says so
  const sends = [];
  let handed = 0;
  const hub = http.createServer((req, res) => {
    let raw = "";
    req.on("data", chunk => { raw += chunk; });
    req.on("end", () => {
      const u = new URL(req.url, "http://x");
      const reply = value => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
      if (u.pathname === "/send") {
        const body = JSON.parse(raw);
        const lost = lose(body) && !sends.some(lose);
        sends.push(body);
        return lost ? req.socket.destroy() : reply({ ok: true, id: sends.length });
      }
      if (u.pathname === "/poll") {
        // A second message comes only once an answer was lost.
        if (handed >= wakes || (handed && !sends.some(lose))) return setTimeout(() => reply({ messages: [], cursor: handed }), 100);
        handed++;
        return reply({ messages: [{ id: handed, from: LEAD, to: u.searchParams.get("session"), text: "please write the file", ts: Date.now() }], cursor: handed });
      }
      return reply({ ok: true, sendIds: true, messages: [], events: [], lessons: [], links: [], cursor: 0, latest: 0,
        peers: [{ session: `host:${project}`, project, kind: "orch", online: true, lastSeen: Date.now() }] });
    });
  });
  await new Promise(resolve => hub.listen(0, "127.0.0.1", resolve));
  const runners = [];
  const start = () => {
    runners.push(reapOnExit(spawn(process.execPath, [join(ROOT, "bin/crew-runner.mjs"), "codex", repo], { cwd: ROOT, stdio: "ignore",
      env: { ...drillEnv({ HOME: home, TRANTOR_NO_DESKTOP_NOTIFY: "1" }), PATH: `${bin}:${process.env.PATH}`,
        RELAY_URL: `http://127.0.0.1:${hub.address().port}`, RELAY_AGENT: "codex", RELAY_PROJECT: project,
        CREW_KICKOFF: "say hi and end your turn", TRANTOR_RETRY_MS: "200" } })));
    return runners.at(-1);
  };
  const stop = async runner => { runner.kill("SIGKILL"); await ended(runner); };
  t.after(async () => {
    for (const runner of runners) await stop(runner);
    hub.closeAllConnections();
    await new Promise(resolve => hub.close(resolve));
    rmSync(root, { recursive: true, force: true });
  });
  const kept = () => { try { return readdirSync(join(home, ".agent-bus", `outbox-codex-${project}`)); } catch { return []; } };
  return { sends, start, stop, kept, home };
}

test("an outcome whose answer was lost is sent again by the next runner, with the same id", async t => {
  const lose = m => m.kind === "receipt" && m.to === LEAD;
  const d = await drill(t, { project: "tt-outbox-done", exit: 0, lose });
  const first = d.start();
  await eventually(() => d.sends.some(lose), "the first try");
  await d.stop(first);
  assert.equal(d.kept().length, 1, "kept on disk");
  d.start();
  const [one, two] = await eventually(() => { const all = d.sends.filter(lose); return all.length > 1 && all; }, "the second try");
  assert.ok(one.requestId);
  assert.equal(two.requestId, one.requestId);
  await eventually(() => !d.kept().length, "the outbox to be empty");
});

test("during a long turn the outcome of the one before is still sent again", async t => {
  const lose = m => m.kind === "receipt" && m.to === LEAD;
  const d = await drill(t, { project: "tt-outbox-long", exit: 0, lose, wakes: 2 });
  d.start();
  const again = await eventually(() => { const all = d.sends.filter(lose); return all.length > 1 && all; }, "the second try while the turn runs");
  assert.equal(again[1].requestId, again[0].requestId);
  writeFileSync(join(d.home, "go"), "");
  await eventually(() => d.sends.filter(lose).length > 2 && !d.kept().length, "the second outcome");
  assert.equal(new Set(d.sends.filter(lose).map(m => m.requestId)).size, 2);
});

test("a park alert whose answer was lost is sent again with the same id", async t => {
  const lose = m => m.kind === "alert" && /PARKED/.test(m.text);
  const d = await drill(t, { project: "tt-outbox-park", exit: 1, lose });
  d.start();
  const [one, two] = await eventually(() => { const all = d.sends.filter(lose); return all.length > 1 && all; }, "the second try");
  assert.ok(one.requestId);
  assert.equal(two.requestId, one.requestId);
  assert.equal(two.to, "host:tt-outbox-park");
});
