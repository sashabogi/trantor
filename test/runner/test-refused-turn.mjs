// #17918/#17862: the real runner with a fake codex. A refused request ends there and the seat takes the next card.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { drillEnv } from "../drill-env.mjs";
import { owes, parkOf } from "../lib/seat-file.mjs";
import { ended, eventually } from "../lib/waits.mjs";

const FLAGGED = "ERROR: This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request.";
const FORBIDDEN = "ERROR: unexpected status 403 Forbidden, url: https://chatgpt.com/backend-api/codex/responses";
const PROJ = "tt-refused", OWNER = "owner@laptop";
const read = path => { try { return readFileSync(path, "utf8"); } catch { return ""; } };

async function seat(t, { says, login = 0 }) {
  const root = mkdtempSync(join(tmpdir(), "tt-refused-")), HOME = join(root, "home"), REPO = join(root, "repo"), bin = join(root, "bin"), BUS = join(HOME, ".agent-bus");
  for (const dir of [BUS, REPO, bin]) mkdirSync(dir, { recursive: true });
  const git = (...args) => execFileSync("git", ["-c", "user.name=d", "-c", "user.email=d@d", ...args], { cwd: REPO, stdio: "ignore" });
  git("init", "-q", "-b", "main"); git("commit", "-q", "--allow-empty", "-m", "init");
  writeFileSync(join(root, "says"), says + "\n");
  writeFileSync(join(bin, "codex"), `#!/bin/sh
if [ "$1" = login ]; then exit ${login}; fi
P="$HOME/.agent-bus/turn-codex-${PROJ}.txt"
if grep -q "card #9001" "$P"; then echo asked >> "${root}/asked"; cat "${root}/says" >&2; exit 1; fi
if grep -q "card #9002" "$P"; then git -c user.name=d -c user.email=d@d commit -q --allow-empty -m next; fi
echo "The work this message asked for is finished, the suite ran green on it, and the card can move on from here without anything else."
`, { mode: 0o755 });

  const queue = [], sends = [], statuses = [], notes = [];
  let id = 0, session = "";
  const hub = http.createServer((req, res) => {
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      const path = new URL(req.url, "http://x").pathname, sent = req.method === "POST" ? JSON.parse(body || "{}") : {};
      const reply = value => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
      if (path === "/send") { sends.push(sent); return reply({ ok: true, id: 100 + sends.length }); }
      if (path === "/register") { session = sent.session; statuses.push(String(sent.status)); return reply({ ok: true, peers: [] }); }
      if (path === "/task/update") { notes.push(sent); return reply({ ok: true }); }
      if (path === "/card") return reply({ ok: true, task: { id: Number(new URL(req.url, "http://x").searchParams.get("id")), status: "doing", log: [] } });
      if (path === "/poll") {
        const messages = queue.splice(0).map(text => ({ id: ++id, from: OWNER, to: session, project: PROJ, text, ts: Date.now() }));
        return messages.length ? reply({ messages, cursor: id }) : setTimeout(() => reply({ messages: [], cursor: id }), 100);
      }
      return reply({ ok: true, messages: [], events: [], lessons: [], peers: [], contracts: [], links: [], cursor: id });
    });
  });
  await new Promise(resolve => hub.listen(0, "127.0.0.1", resolve));
  const runner = spawn(process.execPath, ["bin/crew-runner.mjs", "codex", REPO], { stdio: "ignore",
    env: { ...drillEnv({ TRANTOR_NO_DESKTOP_NOTIFY: "1" }), HOME, PATH: bin + ":" + process.env.PATH, RELAY_URL: "http://127.0.0.1:" + hub.address().port,
      RELAY_AGENT: "codex", RELAY_PROJECT: PROJ, CREW_KICKOFF: "say hi and end your turn", TRANTOR_RETRY_MS: "300" } });
  t.after(async () => { runner.kill("SIGKILL"); await ended(runner); hub.closeAllConnections(); hub.close(); rmSync(root, { recursive: true, force: true }); });
  return {
    ask: text => queue.push(text), sends, statuses, notes,
    toOwner: () => sends.filter(m => m.to === OWNER).map(m => m.text),
    asked: () => read(join(root, "asked")).split("\n").filter(Boolean).length,
    pending: () => owes(join(BUS, "pending-codex-" + PROJ + ".json")),
    parked: () => parkOf(join(BUS, "park-codex-" + PROJ + ".json")) !== null,
    rows: () => read(join(BUS, "logs", "codex-" + PROJ + ".jsonl")).split("\n").filter(Boolean).map(line => JSON.parse(line)),
  };
}

for (const [name, says, words] of [
  ["the recorded refusal after a 403", FORBIDDEN + "\n" + FLAGGED, /flagged for possible cybersecurity risk/],
  ["a bare 403 while the login works", FORBIDDEN, /403 Forbidden/],
]) test(name + " ends the turn as refused and the seat takes the next card", async t => {
  const s = await seat(t, { says });
  s.ask("contract: card #9001, review our own code");
  await eventually(() => s.toOwner().length, "the assigner to hear about the first card");
  assert.match(s.toOwner()[0], words);
  assert.match(s.toOwner()[0], /declined the request/);
  s.ask("contract: card #9002, the next thing");
  await eventually(() => s.toOwner().some(text => /done on/.test(text)) && !s.pending(), "the seat to finish the next card");
  assert.equal(s.toOwner().length, 2, s.toOwner().join("\n"));
  assert.equal(s.asked(), 1, "the refused text went to the provider once");
  assert.ok(!s.parked() && !s.sends.some(m => /PARKED|FAILED|DOWN|credentials/.test(m.text)), JSON.stringify(s.sends));
  assert.ok(!s.statuses.some(status => /errored|down|parked/.test(status)), s.statuses.join(", "));
  assert.equal(s.notes.filter(n => n.id === 9001 && words.test(n.note)).length, 1);
  const row = s.rows().find(r => r.card === 9001);
  assert.deepEqual([row.outcome, row.authFailed, /^classified refused because/.test(row.verdict)], ["rejected", false, true]);
});

test("a bare 403 from a CLI that has no login parks the seat as auth and keeps the message", async t => {
  const s = await seat(t, { says: FORBIDDEN, login: 1 });
  s.ask("contract: card #9001, review our own code");
  await eventually(() => s.parked() && s.toOwner().some(text => /PARKED on .*\(auth\)/.test(text)), "the seat to park as auth");
  assert.ok(!s.toOwner().some(text => /declined the request/.test(text)), s.toOwner().join("\n"));
  assert.ok(s.pending());
});
