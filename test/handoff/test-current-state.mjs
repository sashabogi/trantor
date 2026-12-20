#!/usr/bin/env node
// #13871: a handoff's progress must come from git, the board and a memory file, not one model
// summary written at a full context. Hermetic: temp HOME, temp AGENT_BUS_DIR, no hub, no LLM.
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { spawnSync, execFileSync } from "node:child_process";

let pass = 0, fail = 0;
const ok = (name, cond, detail = "") => {
  if (cond) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}${detail ? `\n        ${detail}` : ""}`); }
};

const out = new URL("../../.agent-bus-out/", import.meta.url).pathname;
mkdirSync(out, { recursive: true });
const dir = mkdtempSync(join(out, "curstate-"));
process.env.HOME = dir;
delete process.env.CLAUDE_CONFIG_DIR;
process.env.AGENT_BUS_DIR = join(dir, "bus");
process.env.RELAY_URL = "http://127.0.0.1:1";
process.env.TRANTOR_NO_SCROOGE = "1";
process.env.TRANTOR_NO_HANDOFF_SPAWN = "1";

const { gitFacts, computeFacts, renderFacts, stateTurnLabel, handoffFactsBlock } = await import("../../hooks/lib/handoff-facts.mjs");
const { applyCurrentState, appendProgress, currentStatePath, standingFactLines, operatorNames, isOperatorAction, STANDING_KEEP, STATE_FILE } = await import("../../hooks/lib/current-state.mjs");
const { writeHandoff, readFirstPaths } = await import("../../hooks/lib/handoff.mjs");
const { progressFor } = await import("../../hooks/progress-log.mjs");
const { memoryDirectory } = await import("../../lib/memory-pins.mjs");
const { DERIVED_NOTE } = await import("../../lib/state/derive.mjs");
const { stateError } = await import("../../lib/state/schema.mjs");

const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const commit = (cwd, msg) => { writeFileSync(join(cwd, `f-${Math.random().toString(36).slice(2)}.txt`), msg); git(cwd, "add", "."); git(cwd, "commit", "-m", msg); };

// A repo with a bare upstream, two commits ahead.
const bare = join(dir, "origin.git");
const repo = join(dir, "proj");
mkdirSync(repo, { recursive: true });
git(dir, "init", "--bare", "-b", "main", bare);
git(repo, "init", "-b", "main");
commit(repo, "one");
git(repo, "remote", "add", "origin", bare);
git(repo, "push", "-u", "origin", "main");
commit(repo, "two");
commit(repo, "three");

console.log("\nthe facts come from git and the board");
{
  const g = gitFacts(repo);
  ok("unpushed count comes from git against the upstream", g.ahead === 2 && g.branch === "main" && g.upstream === "origin/main", JSON.stringify(g));
  const lone = join(dir, "lone");
  mkdirSync(lone);
  git(lone, "init", "-b", "main");
  commit(lone, "x");
  const l = gitFacts(lone);
  ok("no upstream reports unknown, not zero", l.ahead === null && l.upstream === "" && l.branch === "main", JSON.stringify(l));
  ok("…and says so in words", /no upstream configured, so the unpushed count is unknown/.test(renderFacts({ computedAt: "t", ...l, board: { ok: true, counts: {}, cards: [] } })));

  const up = computeFacts({ projectDir: repo, projectName: "p", hubGet: () => ({ ok: false, reason: "curl timed out after 3s" }) });
  const txt = renderFacts(up);
  ok("a hub timeout is stated, not read as an empty board", !up.board.ok && /could not be read at handoff \(curl timed out after 3s\)/.test(txt), txt);
  ok("…and the git half still lands", /Branch main: 2 commit\(s\) ahead of origin\/main, unpushed/.test(txt));

  const board = computeFacts({ projectDir: repo, projectName: "p", hubGet: (path) => ({ ok: /catchup\?project=p/.test(path), json: {
    counts: { doing: 1, todo: 2 }, doing: [{ id: 7, title: "Fix the thing", assignee: "codex:p" }], todo: [{ id: 9, title: "Later" }] } }) });
  const bt = renderFacts(board);
  ok("open cards ride the facts with their status", /#7 doing \(codex:p\): Fix the thing/.test(bt) && /#9 todo: Later/.test(bt) && /1 doing, 0 testing/.test(bt), bt);
  ok("the block is labeled as computed, not written by the model", /not written by the model/.test(bt));
}

console.log("\nthe current-state file");
const memDir = memoryDirectory(repo);
mkdirSync(memDir, { recursive: true });
const dated = join(memDir, "project_session_handoff_2026_08_28.md");
writeFileSync(dated, "---\nname: old\ndescription: old\nmetadata:\n  type: project\n---\nold body\n");
const pad = ("- [pad](pad.md) — " + "x".repeat(70) + "\n").repeat(84);
writeFileSync(join(memDir, "MEMORY.md"), `# Index\n- [Old handoff](project_session_handoff_2026_08_28.md) — old\n${pad}`);
const SUMMARY = `# HANDOFF\n\n## TASK\nShip the thing.\n\n## READ FIRST\n- ${dated}\n- docs/PRD.md\n\n## OPEN THREADS\n1. do it\n`;
mkdirSync(join(repo, "docs"), { recursive: true });
writeFileSync(join(repo, "docs/PRD.md"), "prd");
const facts = computeFacts({ projectDir: repo, projectName: "proj", hubGet: () => ({ ok: false, reason: "down" }) });
const rec = { id: "proj-100", projectName: "proj", projectDir: repo, stamp: 1_800_000_000, summary: SUMMARY, state: { task: "Ship the thing", done: [{ id: "d1", text: "wrote it" }], in_flight: [], next: [{ id: "n1", text: "test it" }] } };
const first = applyCurrentState({ record: rec, projectDir: repo, facts });
const body1 = readFileSync(first, "utf8");
ok("the file is written under the memory dir with memory frontmatter", first === currentStatePath(repo) && /^---\nname: project_current_state\n/.test(body1) && /metadata:\n  node_type: memory\n  type: project/.test(body1), body1.slice(0, 160));
ok("it holds task, facts, done, in flight, next and the handoff id", ["Ship the thing", "## Facts", "wrote it", "## In flight", "test it", "proj-100", "2 commit(s) ahead"].every(s => body1.includes(s)), body1);

appendProgress(repo, "commit abc123 first", new Date("2026-11-19T10:00:00Z"));
const rec2 = { ...rec, id: "proj-200", summary: SUMMARY, state: null };
applyCurrentState({ record: rec2, projectDir: repo, facts });
const body2 = readFileSync(first, "utf8");
ok("a second handoff REPLACES the file (new id, old id gone)", body2.includes("proj-200") && !body2.includes("proj-100"));
ok("…but the progress lines survive the rewrite", body2.includes("commit abc123 first"));
const index = readFileSync(join(memDir, "MEMORY.md"), "utf8");
ok("exactly ONE index line for it, after two handoffs and a progress append", index.split("\n").filter(l => l.includes(`(${STATE_FILE})`)).length === 1);
ok("…updated in place with the newest id", index.includes("proj-200") && !index.includes("proj-100"));

console.log("\nREAD FIRST");
ok("it names the current-state file first", readFirstPaths(rec.summary, { projectDir: repo })[0] === first, JSON.stringify(readFirstPaths(rec.summary, { projectDir: repo })));
ok("…and never a dated session-handoff note", !/project_session_handoff_/.test(rec.summary.split("## OPEN THREADS")[0]));
ok("…while the other read-first paths stay", rec.summary.includes("docs/PRD.md"));
ok("dated notes are marked superseded after their frontmatter and NOT deleted", existsSync(dated)
  && /^---\n[\s\S]*?\n---\n> superseded by project_current_state\.md\nold body/.test(readFileSync(dated, "utf8")));
applyCurrentState({ record: { ...rec2 }, projectDir: repo, facts });
ok("…and a later handoff does not stack a second marker", readFileSync(dated, "utf8").split("superseded by").length === 2);
ok("it works when the model's summary named no READ FIRST at all", (() => {
  const r = { ...rec2, summary: "# H\n\n## TASK\nx\n" };
  applyCurrentState({ record: r, projectDir: repo, facts });
  return r.summary.endsWith(`## READ FIRST\n${first}`);
})());

console.log("\nthe memory cap warning");
{
  ok("MEMORY.md over 7.5 KB puts one plain line on the record", /near its cap and needs pruning/.test(rec.memoryWarning || ""), String(rec.memoryWarning));
  const claimed = handoffFactsBlock({ ...rec, facts }, true);
  const peeked = handoffFactsBlock({ ...rec, facts }, false);
  ok("the claiming successor gets it exactly once", claimed.split("needs pruning").length === 2);
  ok("a non-claiming peek (compact) does not repeat it", !/needs pruning/.test(peeked));
  ok("the facts block names the state file to read", claimed.includes(`Read first: ${first}`) && /not model-written/.test(claimed));
  const small = mkdtempSync(join(out, "curstate-small-"));
  const smallRepo = join(small, "p"); mkdirSync(smallRepo);
  const r3 = { id: "p-1", projectName: "p", stamp: 1, summary: "# H", state: null };
  applyCurrentState({ record: r3, projectDir: smallRepo, facts });
  ok("an index under the threshold says nothing", r3.memoryWarning === "");
  rmSync(small, { recursive: true, force: true });
}

console.log("\nthrough writeHandoff");
{
  const { record, file } = writeHandoff({ projectDir: repo, projectName: "proj", sessionId: "s1", transcript: "", trigger: "manual-skill", summary: SUMMARY, force: true });
  ok("the record carries the computed facts", record.facts?.ahead === 2 && record.facts.board.ok === false);
  ok("…and the current-state path and cap warning", record.currentStatePath === first && /near its cap/.test(record.memoryWarning));
  ok("READ FIRST on the stored record names the state file, not the dated note", readFirstPaths(record.summary, { projectDir: repo })[0] === first && !/READ FIRST[\s\S]*project_session_handoff/.test(record.summary));
  rmSync(file, { force: true });
}

console.log("\nin-session progress");
{
  const fresh = join(dir, "fresh"); mkdirSync(fresh);
  git(fresh, "init", "-b", "main");
  const fm = memoryDirectory(fresh); mkdirSync(fm, { recursive: true });
  ok("no state file and no memory dir means no write", appendProgress(join(dir, "nowhere"), "x") === false);
  ok("a card move yields a progress line", progressFor({ tool_name: "mcp__plugin_trantor_relay__relay_task_move", tool_input: { id: 12, status: "testing", note: "done: 5 pass" } }) === "card #12 -> testing: done: 5 pass");
  ok("a failed card move yields none", progressFor({ tool_name: "mcp__plugin_trantor_relay__relay_task_move", tool_input: { id: 12, status: "done" }, tool_response: { isError: true } }) === "");
  commit(fresh, "fix the widget");
  const run = (input) => spawnSync(process.execPath, [new URL("../../hooks/progress-log.mjs", import.meta.url).pathname], { input: JSON.stringify(input), encoding: "utf8", timeout: 10000, env: { PATH: process.env.PATH, HOME: dir } });
  const r = run({ tool_name: "Bash", cwd: fresh, tool_input: { command: "git commit -m x" } });
  const text = readFileSync(join(fm, STATE_FILE), "utf8");
  ok("the hook appends a dated commit line and exits clean", r.status === 0 && /- \d{4}-\d\d-\d\d \d\d:\d\d commit [0-9a-f]+ fix the widget/.test(text), r.stderr + text);
  ok("…creating the index line too", readFileSync(join(fm, "MEMORY.md"), "utf8").includes(`(${STATE_FILE})`));
  run({ tool_name: "Bash", cwd: fresh, tool_input: { command: "ls" } });
  run({ tool_name: "mcp__plugin_trantor_relay__relay_task_move", cwd: fresh, tool_input: { id: 3, status: "doing" } });
  const after = readFileSync(join(fm, STATE_FILE), "utf8");
  ok("a Bash call that is not a commit adds nothing; a card move adds its line", after.split("\n").filter(l => l.startsWith("- 20")).length === 2 && after.includes("card #3 -> doing"), after);
  ok("one index line still", readFileSync(join(fm, "MEMORY.md"), "utf8").split("\n").filter(l => l.includes(STATE_FILE)).length === 1);
}

console.log("\nthe turn label");
{
  ok("a real turn is shown", stateTurnLabel({ cursor: { turn: 7 }, notes: "" }) === ", turn 7");
  ok("turn 0 is dropped, not printed", stateTurnLabel({ cursor: { turn: 0 } }) === "");
  ok("a state derived at handoff drops the placeholder number", stateTurnLabel({ cursor: { turn: 1 }, notes: `${DERIVED_NOTE}\nmore` }) === "");
  ok("a missing cursor is dropped", stateTurnLabel({}) === "");
  const src = readFileSync(new URL("../../hooks/lib/handoff-context.mjs", import.meta.url), "utf8");
  ok("sessionstart no longer prints the bare turn", !/turn \$\{sanitize\(String\(handoff\.state\.cursor/.test(src) && src.includes("stateTurnLabel(handoff.state)") && src.includes("handoffFactsBlock(handoff, claimed"));
}

const sectionBody = (text, heading) => {
  const lines = String(text || "").split(/\r?\n/);
  const start = lines.findIndex(l => l.trim() === `## ${heading}`);
  if (start < 0) return "";
  const out = [];
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##\s+/.test(lines[i])) break;
    out.push(lines[i]);
  }
  return out.join("\n");
};

console.log("\n#15854: standing facts and operator actions survive rewrites and Progress trimming");
{
  const sr = join(dir, "standing");
  mkdirSync(sr, { recursive: true });
  git(sr, "init", "-b", "main");
  commit(sr, "seed standing repo");
  const sf = computeFacts({ projectDir: sr, projectName: "standing", hubGet: () => ({ ok: false, reason: "down" }) });
  const baseRec = { id: "standing-1", projectName: "standing", stamp: 1_800_000_100, summary: "# H\n\n## TASK\nKeep facts.\n", state: null };
  const sp = applyCurrentState({ record: { ...baseRec }, projectDir: sr, facts: sf });

  const manualFact = "- Portal credentials live in Chrome profile 2";
  const opLines = [
    "- 2026-12-09 14:10 imported portal logins into the Chrome password manager (CSV)",
    "- 2026-12-09 14:20 operator confirmed staging DNS cutover",
    "- 2026-12-09 14:30 signed in to Venice and Estero portals",
    "- 2026-12-09 14:40 approved prod release 0.19.0",
  ];
  const nonOp = "- 2026-12-09 14:50 commit aaa1111 unrelated cleanup";
  const filler = Array.from({ length: 42 }, (_, i) => `- 2026-12-10 04:${String(i).padStart(2, "0")} commit bbb${String(i).padStart(4, "0")} step ${i}`);
  const seeded = readFileSync(sp, "utf8")
    .replace("## Standing facts and operator actions\n- none recorded", `## Standing facts and operator actions\n${manualFact}`)
    .replace(/## Progress[\s\S]*$/, `## Progress\n${[...opLines, nonOp, ...filler].join("\n")}\n`);
  writeFileSync(sp, seeded);

  applyCurrentState({ record: { ...baseRec, id: "standing-2", stamp: 1_800_000_200 }, projectDir: sr, facts: sf });
  const after1 = readFileSync(sp, "utf8");
  const standingSec = sectionBody(after1, "Standing facts and operator actions");
  const progressSec = sectionBody(after1, "Progress");
  ok("standing facts section carries manual facts forward across rewrite", standingSec.includes(manualFact), standingSec);
  ok("operator Progress lines are copied into standing facts before Progress is trimmed",
    opLines.every(l => standingSec.includes(l)), standingSec);
  ok("trimmed operator lines vanished from Progress but survived in standing facts",
    opLines.every(l => !progressSec.includes(l) && standingSec.includes(l)), progressSec);
  ok("non-operator Progress lines are not copied into standing facts", !standingSec.includes(nonOp), standingSec);

  applyCurrentState({ record: { ...baseRec, id: "standing-3", stamp: 1_800_000_300 }, projectDir: sr, facts: sf });
  const after2 = readFileSync(sp, "utf8");
  ok("a second rewrite keeps all standing facts with zero duplicates",
    standingFactLines(after2).length === 1 + opLines.length && opLines.every(l => after2.split(l).length === 2),
    JSON.stringify(standingFactLines(after2)));

  appendProgress(sr, "operator approved Lee County retry", new Date("2026-12-10T05:00:00Z"));
  for (let i = 0; i < 41; i++) {
    appendProgress(sr, `commit ccc${String(i).padStart(4, "0")} more work ${i}`, new Date(Date.parse("2026-12-10T05:01:00Z") + i * 60_000));
  }
  const afterAppendTrim = readFileSync(sp, "utf8");
  ok("appendProgress promotes an operator line into standing facts before trimming it out of Progress",
    sectionBody(afterAppendTrim, "Standing facts and operator actions").includes("operator approved Lee County retry")
    && !sectionBody(afterAppendTrim, "Progress").includes("operator approved Lee County retry"),
    afterAppendTrim);

  // 60-line standing-facts history caps to the newest 25 lines.
  const sixty = Array.from({ length: 60 }, (_, i) => `- 2026-12-09 00:${String(i).padStart(2, "0")} operator event #${i + 1}`);
  const withSixty = readFileSync(sp, "utf8")
    .replace(/## Standing facts and operator actions[\s\S]*?(?=## Done)/, `## Standing facts and operator actions\n${sixty.join("\n")}\n\n`)
    .replace(/## Progress[\s\S]*$/, "## Progress\n");
  writeFileSync(sp, withSixty);
  applyCurrentState({ record: { ...baseRec, id: "standing-4", stamp: 1_800_000_400 }, projectDir: sr, facts: sf });
  const cappedLines = standingFactLines(readFileSync(sp, "utf8"));
  ok("a 60-line standing-facts history keeps only the newest 25 lines",
    cappedLines.length === STANDING_KEEP
    && STANDING_KEEP === 25
    && cappedLines[0].endsWith("operator event #36")
    && cappedLines[24].endsWith("operator event #60")
    && !cappedLines.some(l => l.endsWith("operator event #35")),
    JSON.stringify({ len: cappedLines.length, first: cappedLines[0], last: cappedLines[cappedLines.length - 1] }));

  // operatorNames from config.json: configured names match case-insensitively, unconfigured do not.
  const busCfg = join(process.env.AGENT_BUS_DIR, "config.json");
  const homeCfgDir = join(dir, ".agent-bus");
  mkdirSync(process.env.AGENT_BUS_DIR, { recursive: true });
  mkdirSync(homeCfgDir, { recursive: true });
  writeFileSync(join(homeCfgDir, "config.json"), JSON.stringify({ operatorNames: ["Jordan"] }));
  ok("operatorNames reads ~/.agent-bus/config.json when bus override is unset",
    JSON.stringify(operatorNames({ HOME: dir })) === JSON.stringify(["Jordan"]),
    JSON.stringify(operatorNames({ HOME: dir })));
  rmSync(join(homeCfgDir, "config.json"), { force: true });

  ok("without operatorNames configured, plain personal names are not matched",
    !isOperatorAction("- 2026-12-10 06:00 Alice rotated staging key")
    && !isOperatorAction("- 2026-12-10 06:01 Bob rotated staging key"));

  writeFileSync(busCfg, JSON.stringify({ operatorNames: ["Alice", "M.J.", 42, ""] }));
  try {
    const namedProg = [
      "- 2026-12-10 06:00 alice rotated staging key",
      "- 2026-12-10 06:01 M.J. refreshed portal session",
      "- 2026-12-10 06:02 Bob rotated staging key",
      "- 2026-12-10 06:03 commit fff0001 check malice handling",
    ];
    writeFileSync(sp, readFileSync(sp, "utf8")
      .replace(/## Standing facts and operator actions[\s\S]*?(?=## Done)/, "## Standing facts and operator actions\n- none recorded\n\n")
      .replace(/## Progress[\s\S]*$/, `## Progress\n${namedProg.join("\n")}\n`));
    applyCurrentState({ record: { ...baseRec, id: "standing-5", stamp: 1_800_000_500 }, projectDir: sr, facts: sf });
    const namedStanding = sectionBody(readFileSync(sp, "utf8"), "Standing facts and operator actions");
    ok("configured operatorNames match case-insensitively (with word boundaries) and unconfigured names do not",
      namedStanding.includes("alice rotated staging key")
      && namedStanding.includes("M.J. refreshed portal session")
      && !namedStanding.includes("Bob rotated staging key")
      && !namedStanding.includes("malice handling"),
      namedStanding);
  } finally {
    rmSync(busCfg, { force: true });
  }
}

console.log("\n#15854: empty Done is filled from git commits since the previous handoff");
{
  const bareDone = join(dir, "done-origin.git");
  const dr = join(dir, "done-repo");
  mkdirSync(dr, { recursive: true });
  git(dir, "init", "--bare", "-b", "main", bareDone);
  git(dr, "init", "-b", "main");
  commit(dr, "initial baseline before handoff");
  git(dr, "remote", "add", "origin", bareDone);
  git(dr, "push", "-u", "origin", "main");

  const df = computeFacts({ projectDir: dr, projectName: "doneproj", hubGet: () => ({ ok: false, reason: "down" }) });
  const dp = applyCurrentState({
    record: { id: "doneproj-1", projectName: "doneproj", stamp: 1_800_000_100, summary: "# H\n\n## TASK\nShip.\n", state: { task: "Ship", done: [], in_flight: [], next: [] } },
    projectDir: dr, facts: df,
  });

  commit(dr, "feat: add Venice relogin");
  commit(dr, "fix: handle portal timeout");
  git(dr, "push", "origin", "main");

  const recEmpty = { id: "doneproj-2", projectName: "doneproj", stamp: 1_800_000_200, summary: "# H\n\n## TASK\nShip.\n", state: null };
  applyCurrentState({ record: recEmpty, projectDir: dr, facts: df });
  const doneSec = sectionBody(readFileSync(dp, "utf8"), "Done");
  ok("empty Done fills with pushed commits since the previous handoff",
    doneSec.includes("feat: add Venice relogin") && doneSec.includes("fix: handle portal timeout") && !doneSec.includes("- none recorded"),
    doneSec);
  ok("commits from before the previous handoff are excluded from Done",
    !doneSec.includes("initial baseline before handoff"), doneSec);

  commit(dr, "chore: post-handoff tweak");
  applyCurrentState({
    record: { id: "doneproj-3", projectName: "doneproj", stamp: 1_800_000_300, summary: "# H\n\n## TASK\nShip.\n", state: { task: "Ship", done: [{ id: "d1", text: "explicit done item" }], in_flight: [], next: [] } },
    projectDir: dr, facts: df,
  });
  const keptDoneSec = sectionBody(readFileSync(dp, "utf8"), "Done");
  ok("non-empty Done is preserved without overwriting from git",
    keptDoneSec.includes("explicit done item") && !keptDoneSec.includes("chore: post-handoff tweak"),
    keptDoneSec);

  writeFileSync(dp, readFileSync(dp, "utf8").replace(/Written by handoff .*/, "Written by handoff doneproj-legacy at 2020-01-01T00:00:00.000Z. Rewritten at every handoff."));
  applyCurrentState({ record: { id: "doneproj-4", projectName: "doneproj", stamp: 1_800_000_400, summary: "# H\n\n## TASK\nShip.\n", state: null }, projectDir: dr, facts: df });
  const legacyDoneSec = sectionBody(readFileSync(dp, "utf8"), "Done");
  ok("legacy current-state files without HEAD sha fall back to previous handoff timestamp",
    legacyDoneSec.includes("chore: post-handoff tweak"), legacyDoneSec);
}

console.log("\n#15854: Next drops items whose card moved to testing or done in Progress");
{
  const nr = join(dir, "next-repo");
  mkdirSync(nr, { recursive: true });
  git(nr, "init", "-b", "main");
  commit(nr, "seed next repo");
  const nf = computeFacts({ projectDir: nr, projectName: "nextproj", hubGet: () => ({ ok: false, reason: "down" }) });
  const np = applyCurrentState({
    record: { id: "nextproj-1", projectName: "nextproj", stamp: 1_800_000_100, summary: "# H\n\n## TASK\nTrack cards.\n", state: null },
    projectDir: nr, facts: nf,
  });

  const prog = [
    "- 2026-12-09 10:00 card #43 -> done: merged",
    ...Array.from({ length: 42 }, (_, i) => `- 2026-12-10 01:${String(i).padStart(2, "0")} commit ddd${String(i).padStart(4, "0")} filler ${i}`),
    "- 2026-12-10 02:00 card #42 -> doing: started",
    "- 2026-12-10 02:10 card #42 -> testing: 8 pass",
    "- 2026-12-10 02:20 card #44 -> testing: first try",
    "- 2026-12-10 02:30 card #44 -> failed: flaky test",
    "- 2026-12-10 02:40 card #45 -> doing: in progress",
    "- 2026-12-10 02:50 commit eee9999 wire #47 to testing helper",
  ];
  writeFileSync(np, readFileSync(np, "utf8").replace(/## Progress[\s\S]*$/, `## Progress\n${prog.join("\n")}\n`));

  const nextRec = {
    id: "nextproj-2", projectName: "nextproj", stamp: 1_800_000_200,
    summary: "# H\n\n## TASK\nTrack cards.\n",
    state: {
      task: "Track cards", done: [], in_flight: [],
      next: [
        { id: "n1", text: "#42 wire Venice relogin" },
        { id: "n2", text: "Ship card #43 Estero sync" },
        { id: "n3", text: "#44 retry webhook" },
        { id: "n4", text: "#45 build dashboard" },
        { id: "n5", text: "#420 unrelated larger card" },
        { id: "n6", text: "#46 follow-up (after #43)" },
        { id: "n7", text: "decide: check billing" },
        { id: "n8", text: "#47 commit mention only" },
      ],
    },
  };
  applyCurrentState({ record: nextRec, projectDir: nr, facts: nf });
  const nextSec = sectionBody(readFileSync(np, "utf8"), "Next");
  ok("Next drops card #42 moved to testing and card #43 moved to done (even pre-trim)",
    !nextSec.includes("#42 ") && !nextSec.includes("#43 Estero")
    && !nextRec.state.next.some(i => i.id === "n1" || i.id === "n2"),
    nextSec);
  ok("Next keeps cards that failed after testing, remain doing, have no card number, share a prefix, or only appear in commit subjects",
    ["#44 retry webhook", "#45 build dashboard", "#420 unrelated larger card", "#46 follow-up (after #43)", "decide: check billing", "#47 commit mention only"].every(s => nextSec.includes(s))
    && nextRec.state.next.length === 6,
    nextSec);
}

console.log("\n#15854: unchanged-file case and writeHandoff drill");
{
  const ur = join(dir, "unchanged-repo");
  mkdirSync(ur, { recursive: true });
  git(ur, "init", "-b", "main");
  commit(ur, "old commit before handoff");
  const uf = computeFacts({ projectDir: ur, projectName: "unch", hubGet: () => ({ ok: false, reason: "down" }) });
  const state = { task: "Steady", done: [], in_flight: [{ id: "f1", text: "checking #88" }], next: [{ id: "n1", text: "#88 keep open" }] };
  const recA = { id: "unch-1", projectName: "unch", stamp: 1_800_000_500, summary: "# H\n\n## TASK\nSteady.\n", state };
  const up = applyCurrentState({ record: { ...recA }, projectDir: ur, facts: uf });
  const withStanding = readFileSync(up, "utf8")
    .replace("## Standing facts and operator actions\n- none recorded", "## Standing facts and operator actions\n- Keep prod port 3000")
    .replace(/## Progress[\s\S]*$/, "## Progress\n- 2026-12-10 04:00 card #88 -> doing: working\n");
  writeFileSync(up, withStanding);

  applyCurrentState({ record: { ...recA }, projectDir: ur, facts: uf });
  const snap1 = readFileSync(up, "utf8");
  applyCurrentState({ record: { ...recA }, projectDir: ur, facts: uf });
  const snap2 = readFileSync(up, "utf8");
  ok("re-running applyCurrentState with unchanged repo and inputs leaves the file byte-identical", snap1 === snap2);

  applyCurrentState({ record: { ...recA, id: "unch-2", stamp: 1_800_000_600 }, projectDir: ur, facts: uf });
  const snap3 = readFileSync(up, "utf8");
  ok("a new handoff with no new commits or completions keeps Done empty, Next intact, and standing facts intact",
    sectionBody(snap3, "Done").includes("- none recorded")
    && !sectionBody(snap3, "Done").includes("old commit before handoff")
    && sectionBody(snap3, "Next").includes("#88 keep open")
    && sectionBody(snap3, "Standing facts and operator actions").includes("- Keep prod port 3000"),
    snap3);

  const prevFlag = process.env.TRANTOR_STATE_HANDOFF;
  process.env.TRANTOR_STATE_HANDOFF = "1";
  try {
    commit(ur, "shipped #88 widget fix");
    appendProgress(ur, "card #88 -> done: drill verified", new Date("2026-12-10T06:00:00Z"));
    const drillSummary = "# HANDOFF\n\n## TASK\nShip #88 and #89.\n\n## OPEN THREADS & NEXT STEPS\n1. #88 keep open\n2. #89 follow-up item\n";
    const { record: drillRec, file: drillFile } = writeHandoff({
      projectDir: ur, projectName: "unch", sessionId: "s-drill", transcript: "", trigger: "manual-skill", summary: drillSummary, force: true,
    });
    const drillMd = readFileSync(up, "utf8");
    ok("writeHandoff drill: Done lists shipped commit, finished #88 is gone from Next, #89 stays, and record.state stays schema-valid",
      sectionBody(drillMd, "Done").includes("shipped #88 widget fix")
      && !sectionBody(drillMd, "Next").includes("#88")
      && sectionBody(drillMd, "Next").includes("#89 follow-up item")
      && drillRec.state?.done?.some(i => i.text.includes("shipped #88 widget fix"))
      && !drillRec.state?.next?.some(i => i.text.includes("#88"))
      && drillRec.state?.next?.some(i => i.text.includes("#89 follow-up item"))
      && stateError(drillRec.state) === "",
      JSON.stringify({ done: drillRec.state?.done, next: drillRec.state?.next, err: stateError(drillRec.state) }));
    rmSync(drillFile, { force: true });
  } finally {
    if (prevFlag === undefined) delete process.env.TRANTOR_STATE_HANDOFF;
    else process.env.TRANTOR_STATE_HANDOFF = prevFlag;
  }
}

rmSync(dir, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
