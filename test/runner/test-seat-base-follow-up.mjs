// #17811: main moves while a seat works on a card. A follow-up goes on; only a real conflict stops it.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { auditSeat } from "../../lib/harvest.mjs";
import { alignSeatWorktree } from "../../lib/seat-worktree.mjs";
import { drillEnv } from "../drill-env.mjs";
import { killRunner, spawnRunner } from "../lib/runner-process.mjs";
import { eventually } from "../lib/waits.mjs";

const project = "tt-follow", session = `codex:${project}`, card = 7101;
const git = (dir, ...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const read = path => { try { return readFileSync(path, "utf8"); } catch { return ""; } };

function repositories(t) {
  const home = mkdtempSync(join(tmpdir(), "tt-follow-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const origin = join(home, "origin.git"), main = join(home, "main"), seat = join(home, ".agent-bus/worktrees", project, "codex");
  git(home, "init", "-q", "--bare", "-b", "main", origin);
  git(home, "init", "-q", "-b", "main", main);
  git(main, "config", "user.name", "drill"); git(main, "config", "user.email", "drill@example.test");
  git(main, "remote", "add", "origin", origin);
  const publish = (file, text) => {
    writeFileSync(join(main, file), text);
    git(main, "add", file); git(main, "commit", "-qm", `main changes ${file}`); git(main, "push", "-q", "origin", "main");
    return git(main, "rev-parse", "HEAD");
  };
  const first = publish("start.txt", "start\n");
  git(main, "worktree", "add", "-q", "-b", "seat/codex", seat);
  const work = (file, text) => {
    writeFileSync(join(seat, file), text);
    git(seat, "add", file); git(seat, "commit", "-qm", `seat changes ${file} #${card}`);
    return git(seat, "rev-parse", "HEAD");
  };
  const align = (base, options = {}) => alignSeatWorktree({ dir: seat, project, agent: "codex", base, originDefaultHead: base,
    receiptsRoot: home, followUp: true, log: () => {}, ...options });
  return { home, main, seat, first, publish, work, align };
}

test("a follow-up merges the new base and keeps committed and open work", t => {
  const { seat, publish, work, align } = repositories(t);
  const mine = work("mine.txt", "seat\n"), base = publish("theirs.txt", "main\n");
  writeFileSync(join(seat, "open.txt"), "not committed\n");
  const result = align(base);
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.merged, true);
  for (const commit of [mine, base]) git(seat, "merge-base", "--is-ancestor", commit, "HEAD");
  assert.equal(read(join(seat, "open.txt")), "not committed\n");
  assert.deepEqual(align(base), { ok: true, to: result.to, parked: "" });
});

test("a conflict is named and changes nothing", t => {
  const { seat, publish, work, align } = repositories(t);
  const mine = work("start.txt", "seat\n"), base = publish("start.txt", "main\n");
  const result = align(base);
  assert.equal(result.ok, false);
  assert.match(result.reason, /conflicts with the work on seat\/codex in start\.txt/);
  assert.equal(git(seat, "rev-parse", "HEAD"), mine);
  assert.equal(git(seat, "status", "--porcelain"), "");
});

test("another card's contract still refuses to carry unmerged work along", t => {
  const { publish, work, align } = repositories(t);
  work("mine.txt", "seat\n");
  assert.match(align(publish("theirs.txt", "main\n"), { followUp: false }).reason, /unmerged seat commits/);
});

test("the runner's merge needs no harvest, a merge with hand-made changes does", t => {
  const { seat, publish, work, align } = repositories(t);
  const mine = work("mine.txt", "seat\n");
  const base = publish("theirs.txt", "main\n");
  align(base);
  const audit = () => auditSeat(seat, { branch: "seat/codex", targetRef: base, receipts: [{ seat: mine, main: base }] }).unharvested;
  assert.deepEqual(audit(), []);
  writeFileSync(join(seat, "mine.txt"), "changed inside the merge\n");
  git(seat, "commit", "-qa", "--amend", "--no-edit");
  assert.equal(audit().length, 1);
});

test("the running seat goes on after main moved, with and without a stated base", async t => {
  const { home, seat, first, publish } = repositories(t);
  const bin = join(home, "bin"), turns = join(home, "turns.log");
  mkdirSync(bin);
  writeFileSync(join(bin, "codex"), `#!/bin/sh
P="$HOME/.agent-bus/turn-codex-${project}.txt"
grep -q "NEW BUS MESSAGE" "$P" || exit 0
if [ ! -f mine.txt ]; then echo seat > mine.txt; git add mine.txt; git commit -qm "seat work #${card}"; fi
SHA=$(grep -E '^base: [0-9a-f]+$' "$P" | tail -1 | cut -d' ' -f2)
if git merge-base --is-ancestor "$SHA" HEAD; then R=contained; else R=missing; fi
if grep -q "merged this base into your branch" "$P"; then M=told; else M=silent; fi
echo "$SHA $R $M" >> "${turns}"
echo "The change is made and checked."
`, { mode: 0o755 });
  const queue = [], moves = [];
  let id = 0, polls = 0;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      const path = new URL(req.url, "http://fixture").pathname;
      const reply = data => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(data)); };
      if (path === "/task/update") moves.push(JSON.parse(body));
      if (path === "/inbox") return reply({ messages: [], cursor: 0 });
      if (path === "/lessons") return reply({ lessons: [] });
      if (path === "/card") return reply({ task: { id: card, title: "Build the follow-up", status: "doing", assignee: session } });
      if (path !== "/poll") return reply({ ok: true });
      polls++;
      setTimeout(() => reply({ messages: queue.splice(0), cursor: id }), 50);
    });
  });
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const runner = spawnRunner([resolve("bin/crew-runner.mjs"), "codex", seat], {
    cwd: seat, stdio: "ignore",
    env: drillEnv({ HOME: home, PATH: `${bin}:${process.env.PATH}`, RELAY_URL: `http://127.0.0.1:${server.address().port}`,
      RELAY_AGENT: "codex", RELAY_PROJECT: project, CREW_KICKOFF: "", TRANTOR_NO_KEYCHAIN: "1", TRANTOR_SECRETS_BACKEND: "file" }),
  });
  t.after(() => killRunner(runner));
  const say = text => queue.push({ id: ++id, ts: Date.now(), from: `orch:${project}`, to: session, text });
  const blocked = () => moves.filter(move => move.status === "blocked").map(move => move.note);
  const turn = async number => {
    await eventually(() => read(turns).trim().split("\n").filter(Boolean).length >= number || blocked().length, `turn ${number}`);
    assert.deepEqual(blocked(), []);
    return read(turns).trim().split("\n")[number - 1];
  };
  await eventually(() => polls > 0, "the runner to listen");
  say(`contract: card #${card}\nbase: ${first}`);
  assert.equal(await turn(1), `${first} contained silent`);

  publish("second.txt", "main moved\n");
  say(`card #${card}: also handle the empty list`);
  assert.equal(await turn(2), `${first} contained silent`);

  const third = publish("third.txt", "main moved again\n");
  say(`card #${card}: use the new helper\nbase: ${third}`);
  assert.equal(await turn(3), `${third} contained told`);
  assert.ok(existsSync(join(seat, "mine.txt")) && existsSync(join(seat, "third.txt")));

  const tip = git(seat, "rev-parse", "HEAD");
  const clash = publish("mine.txt", "main wrote this file too\n");
  say(`card #${card}: once more\nbase: ${clash}`);
  await eventually(() => blocked().length, "the conflict to stop the seat");
  assert.match(blocked()[0], /conflicts with the work on seat\/codex in mine\.txt/);
  assert.equal(git(seat, "rev-parse", "HEAD"), tip);
});

test("alignment parks only this seat's own commits that the new base does not contain", t => {
  const { main, seat, publish, work, align } = repositories(t);
  const landed = work("landed.txt", "landed\n");
  git(main, "merge", "--no-ff", "seat/codex", "-m", "land own work");

  git(main, "checkout", "-q", "-b", "lane/foreign", "main");
  writeFileSync(join(main, "foreign.txt"), "foreign\n");
  git(main, "add", "foreign.txt");
  git(main, "commit", "-qm", "feat: foreign lane commit #16846");
  const foreignPlain = git(main, "rev-parse", "HEAD");
  writeFileSync(join(main, "foreign2.txt"), "foreign2\n");
  git(main, "add", "foreign2.txt");
  git(main, "commit", "-qm", "feat: foreign trailer commit #17933\n\nTrantor-Seat: glm-5:tt-follow");
  const foreignTrailer = git(main, "rev-parse", "HEAD");
  git(main, "checkout", "-q", "main");

  git(seat, "merge", "--no-ff", "lane/foreign", "-m", "merge foreign lane into seat");
  const ownPlain = work("own-plain.txt", "own plain\n");
  writeFileSync(join(seat, "own-trailer.txt"), "own trailer\n");
  git(seat, "add", "own-trailer.txt");
  git(seat, "commit", "-qm", "feat: own trailer work #7101\n\nTrantor-Seat: codex:tt-follow");
  const ownTrailer = git(seat, "rev-parse", "HEAD");

  const nextBase = publish("more-main.txt", "more\n");
  const result = align(nextBase, { followUp: false, originDefaultHead: "" });
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.to, nextBase);
  assert.equal(git(seat, "rev-parse", "HEAD"), nextBase);
  const parkedShas = git(seat, "for-each-ref", "--format=%(objectname)", "refs/heads/harvest").split("\n").filter(Boolean).sort();
  assert.deepEqual(parkedShas, [ownPlain, ownTrailer].sort());
  assert(!parkedShas.includes(landed));
  assert(!parkedShas.includes(foreignPlain));
  assert(!parkedShas.includes(foreignTrailer));
});
