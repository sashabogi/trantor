#!/usr/bin/env node
// A handoff's READ-FIRST list is checked, not merely stated (#8162): a recap is producible from the
// injected summary alone, so a reply was never evidence a successor opened anything. The list is
// data and the evidence is a tool call — ground truth, not testimony. #8232: a lazy summary must
// not be able to disarm the gate either.
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, chmodSync, readFileSync } from "node:fs";

import { join, dirname } from "node:path";

let pass = 0, fail = 0;
const ok = (name, cond, detail = "") => {
  if (cond) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}${detail ? `\n        ${detail}` : ""}`); }
};

const out = new URL("../../.agent-bus-out/", import.meta.url).pathname;
mkdirSync(out, { recursive: true });
const dir = mkdtempSync(join(out, "recap-"));
process.env.AGENT_BUS_DIR = join(dir, "bus");
process.env.HOME = dir;
delete process.env.CLAUDE_CONFIG_DIR;   // memoryDirectory must key off HOME, like Claude Code
const { readFirstPaths, pathsReadIn, writeHandoff, memoryIndexPath, capSummary } = await import("../../hooks/lib/handoff.mjs");
const { currentStatePath } = await import("../../hooks/lib/current-state.mjs");
const { memoryDirectory } = await import("../../lib/memory-pins.mjs");
/** A transcript carrying the given tool calls, in the shape Claude Code actually writes. */
const transcript = (calls) => {
  const p = join(dir, `t-${Math.random().toString(36).slice(2)}.jsonl`);
  writeFileSync(p, calls.map(c =>
    JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: c.name, input: c.input }] } })).join("\n"));
  return p;
};

// The real shape: example-project-a's handoff, which named three memory files and got none of them read.
const SUMMARY = `# HANDOFF — Example Project A

## TASK
Revenue integrity build.

## READ FIRST
- handoff-2026-09-10.md
- revenue-integrity-build.md
- exec-lane-fence-and-rls-ceiling.md

## OPEN THREADS
1. #8152 — exec overview in SQL. See docs/crew/revenue-integrity/TDD.md §4.
`;

for (const name of ["handoff-2026-09-10.md", "revenue-integrity-build.md", "exec-lane-fence-and-rls-ceiling.md"]) writeFileSync(join(dir, name), "fixture");
console.log("\nthe list comes out of the handoff as DATA");
{
  const got = readFirstPaths(SUMMARY, { projectDir: dir });
  ok("all three named files are extracted", got.length === 3, JSON.stringify(got));
  ok("…in the order the handoff gave them", got[0] === "handoff-2026-09-10.md", JSON.stringify(got));
  ok("a file mentioned OUTSIDE the section is not conscripted", !got.includes("docs/crew/revenue-integrity/TDD.md"), JSON.stringify(got));
  ok("a handoff with no read-first section asks for nothing", readFirstPaths("# H\n\n## TASK\nwork.\n").length === 0);
  ok("junk in, empty out — never a throw", readFirstPaths(null).length === 0 && readFirstPaths(undefined).length === 0);
}

console.log("\nthe evidence is a TOOL CALL, never the successor's say-so");
{
  const want = readFirstPaths(SUMMARY, { projectDir: dir });

  // THE FAILURE THIS CARD EXISTS FOR: a successor that recapped beautifully and opened nothing.
  const none = transcript([{ name: "Bash", input: { command: "git status" } }]);
  const r1 = pathsReadIn(none, want);
  ok("a successor that opened nothing has missed all three", r1.missed.length === 3 && r1.read.length === 0, JSON.stringify(r1));

  // The proxy that used to pass: the paths ARE in the transcript — quoted in the injected summary
  // and in the model's own prose — but never opened. Text presence must not count as reading.
  const quoted = join(dir, "quoted.jsonl");
  writeFileSync(quoted, JSON.stringify({ type: "assistant", message: { content: [{ type: "text",
    text: `I have reviewed handoff-2026-09-10.md, revenue-integrity-build.md and exec-lane-fence-and-rls-ceiling.md.` }] } }));
  const r2 = pathsReadIn(quoted, want);
  ok("naming the files in prose is NOT reading them", r2.read.length === 0 && r2.missed.length === 3, JSON.stringify(r2));

  // Actually opening them, by absolute path, as a real Read call does.
  const opened = transcript(want.map(p => ({ name: "Read", input: { file_path: `/Users/x/.claude/projects/proj/memory/${p}` } })));
  const r3 = pathsReadIn(opened, want);
  ok("opening all three by absolute path satisfies the list", r3.missed.length === 0 && r3.read.length === 3, JSON.stringify(r3));

  // Partial is partial — the whole point is naming WHAT was skipped.
  const half = transcript([{ name: "Read", input: { file_path: `/m/handoff-2026-09-10.md` } }]);
  const r4 = pathsReadIn(half, want);
  ok("reading one of three names the other two as missed", r4.read.length === 1 && r4.missed.length === 2, JSON.stringify(r4));
  ok("…and names them specifically", r4.missed.includes("revenue-integrity-build.md"), JSON.stringify(r4.missed));

  // Grep counts: opening a file to search it is reading it.
  const grepped = transcript(want.map(p => ({ name: "Grep", input: { path: `/m/${p}` } })));
  ok("a Grep of the path counts as opened", pathsReadIn(grepped, want).missed.length === 0);

  // Degradation: a transcript that cannot be read must report everything missed, never everything read.
  const gone = pathsReadIn(join(dir, "does-not-exist.jsonl"), want);
  ok("an unreadable transcript fails CLOSED — all missed, never all read", gone.missed.length === 3 && gone.read.length === 0, JSON.stringify(gone));

  ok("an empty want-list is satisfied trivially", pathsReadIn(none, []).missed.length === 0);
}

{
  const route = "app/[team]/ledger/answer-key/week.test.ts";
  mkdirSync(join(dir, "app/[team]/ledger/answer-key"), { recursive: true });
  writeFileSync(join(dir, route), "test");
  const paths = readFirstPaths(`READ FIRST\n- *.test.ts\n- \`${route}\`\n- absent.md\n- docs\n- ${join(dir, route)}`, { projectDir: dir });
  ok("glob fragments and missing files are dropped; bracket paths survive", paths.length === 2 && paths[0] === route);
  for (const command of [`cat "${route}"`, `sed -n '1,20p' '${route}'`, `head -n 20 "${route}"`]) {
    ok("Bash reader counts: " + command, pathsReadIn(transcript([{ name: "Bash", input: { command } }]), [route]).read.length === 1);
  }
  ok("echoing a cat command is not reading", pathsReadIn(transcript([{ name: "Bash", input: { command: `echo cat ${route}` } }]), [route]).read.length === 0);
}

console.log("\nthe gate cannot be disarmed by a lazy summary (#8232)");
{
  // #8232: the summarizer was asked for five sections, none of them READ FIRST, so every machine
  // handoff produced an empty want-list and the gate passed vacuously. A fake scrooge captures the
  // system prompt buildSummary actually sends, then replies with a canned summary in exactly the old
  // five-section shape — the lazy output the floor has to catch.
  const VARS = ["RELAY_URL", "TRANTOR_SCROOGE_BIN", "TRANTOR_NO_SCROOGE", "TRANTOR_STATE_HANDOFF", "RELAY_PROJECT", "RELAY_AGENT", "RELAY_SESSION", "HERDR_PANE_ID", "TRANTOR_ORCH"];
  const saved = Object.fromEntries(VARS.map(k => [k, process.env[k]]));
  let projDir = "", memRoot = "";
  try {
    for (const k of VARS) delete process.env[k];
    process.env.RELAY_URL = "http://127.0.0.1:1";   // storm guard: dead port → fail-open, offline

    // #13875: a DOTTED project path — Claude Code slugs every non-alphanumeric character, so the
    // old slash-only rule pointed READ FIRST at a memory folder nothing ever loads.
    projDir = mkdtempSync(join(out, "recap-proj-1.5-"));
    memRoot = dirname(memoryDirectory(projDir));
    const memIndex = join(memRoot, "memory", "MEMORY.md");
    mkdirSync(join(memRoot, "memory"), { recursive: true });
    writeFileSync(memIndex, "# index — the durable record lives here\n");
    ok("memoryIndexPath resolves the project's index at the encoded-cwd location", memoryIndexPath(projDir) === memIndex, memoryIndexPath(projDir));
    ok("a dotted path lands in the one folder memoryDirectory slugs (Claude Code's rule, not slash-only)", memoryIndexPath(projDir) === join(memoryDirectory(projDir), "MEMORY.md"), `${memoryIndexPath(projDir)} vs ${join(memoryDirectory(projDir), "MEMORY.md")}`);
    ok("READ FIRST's index and the current-state file share the one memory folder Claude Code loads", dirname(memoryIndexPath(projDir)) === dirname(currentStatePath(projDir)), `${dirname(memoryIndexPath(projDir))} vs ${dirname(currentStatePath(projDir))}`);
    ok("memoryIndexPath is empty for a project that has none", memoryIndexPath(join(out, "recap-no-such-proj")) === "");

    const argsFile = join(dir, "scrooge-args.txt");
    const canned = "# HANDOFF — Lazy Machine\n\n## TASK\nShip the thing.\n\n## STATE\nHalf shipped.\n\n## KEY DECISIONS\nUse the simple shape.\n\n## OPEN THREADS & NEXT STEPS\n1. Finish shipping.\n\n## KEY FILES & locations\n- src/thing.mjs\n";
    const cannedFile = join(dir, "scrooge-canned.txt");
    writeFileSync(cannedFile, canned);
    const fake = join(dir, "fake-scrooge.sh");
    writeFileSync(fake, "#!/bin/sh\nprintf '%s\\n' \"$@\" > " + JSON.stringify(argsFile) + "\ncat > /dev/null\ncat " + JSON.stringify(cannedFile) + "\n");
    chmodSync(fake, 0o755);
    process.env.TRANTOR_SCROOGE_BIN = fake;

    // A successor that DID something (Bash) but read nothing — tool_use for pathsReadIn, a text
    // turn so collectTurns has something to digest and buildSummary reaches the summarizer.
    const t = transcript([{ name: "Bash", input: { command: "git status" } }]);
    writeFileSync(t, readFileSync(t, "utf8") + "\n" + JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Taking over the takeover work." }] } }));
    const { record, file } = writeHandoff({ projectDir: projDir, sessionId: "rf-floor", transcript: t, trigger: "context-warn" });

    const asked = readFileSync(argsFile, "utf8");
    ok("the summarizer was ASKED for a READ FIRST section", /--system/.test(asked) && /READ FIRST/.test(asked), asked.slice(0, 160));
    ok("…for memory index and current-state, and NOT generic PRD/TDD/README by default (#15858)",
      /memory index/.test(asked) && /current-state/.test(asked) && /do not list generic project docs/.test(asked));

    ok("the lazy five-section summary is persisted, not discarded", record.summary.startsWith("# HANDOFF — Lazy Machine"));
    ok("…and the floor appended the memory index under READ FIRST", record.summary.includes("## READ FIRST") && record.summary.includes(memIndex));
    const want = readFirstPaths(record.summary);
    // #13871: the current-state file is always named, ahead of the floor.
    ok("the machine-written record yields a NON-EMPTY want-list", want.length === 2 && want[0].endsWith("project_current_state.md") && want[1] === memIndex, JSON.stringify(want));
    const rf = pathsReadIn(t, want, { projectDir: projDir });
    ok("#15707: auto-loaded MEMORY.md is read; current state still needs opening", rf.missed.length === 1 && rf.missed[0] === want[0] && rf.read[0] === memIndex, JSON.stringify(rf));
    const shellRead = transcript([{ name: "Bash", input: { command: `cat "${want[0]}"` } }]);
    ok("#15707: Bash read plus auto-loaded index satisfies takeover", pathsReadIn(shellRead, want, { projectDir: projDir }).missed.length === 0);
    const otherIndex = join(dir, "MEMORY.md");
    writeFileSync(otherIndex, "not auto-loaded");
    ok("#15707: another MEMORY.md is not automatically credited", pathsReadIn(t, [otherIndex], { projectDir: projDir }).missed.length === 1);
    rmSync(file, { force: true });   // never leak into the live handoffs dir

    // A compliant summary is left alone: the floor must not double-append or conscript extras.
    for (const name of readFirstPaths(SUMMARY, { projectDir: dir })) writeFileSync(join(projDir, name), "fixture");
    const rec2 = writeHandoff({ projectDir: projDir, sessionId: "rf-ok", transcript: t, trigger: "context-warn", summary: SUMMARY });
    const want2 = readFirstPaths(rec2.record.summary, { projectDir: projDir });
    ok("a summary that already names read-first paths gets no floor appended",
      want2.length === 4 && want2[0].endsWith("project_current_state.md") && !want2.includes(memIndex), JSON.stringify(want2));
    rmSync(rec2.file, { force: true });
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    if (projDir) rmSync(projDir, { recursive: true, force: true });
    if (memRoot) rmSync(memRoot, { recursive: true, force: true });
  }
}

// The gate and the render must agree on the list. A summary whose must-keeps are heavy pushes the
// elidables out at 4KB, and READ FIRST was one of them: the ledger then demanded files the successor
// was never shown, which is worse than no gate at all (#8232 follow-up on #8222's section-aware cut).
{
  const big = (n) => "x".repeat(n);
  mkdirSync(join(dir, "docs"), { recursive: true });
  writeFileSync(join(dir, "docs/PRD.md"), "fixture");
  const memory = join(dir, "MEMORY.md");
  writeFileSync(memory, "fixture");
  const heavy = ["# HANDOFF", `## TASK\n${big(2200)}`, `## STATE\n${big(2200)}`,
    `## READ FIRST\n- ${memory}\n- docs/PRD.md`,
    "## OPEN THREADS & NEXT STEPS\n1. first thread\n2. second thread",
    `## KEY FILES\n${big(500)}`].join("\n\n");
  const demanded = readFirstPaths(heavy, { projectDir: dir });
  const shown = readFirstPaths(capSummary(heavy, 4096), { projectDir: dir });
  ok("#8232: the render cannot drop the READ FIRST list the gate checks", shown.length === demanded.length && demanded.length === 2, JSON.stringify({ demanded, shown }));
  ok("#8232: …and the work order still survives beside it", capSummary(heavy, 4096).includes("1. first thread"));
}

console.log("\n#15858: generic project docs are never forced; current-state stays required; cap holds");
{
  const proj = mkdtempSync(join(out, "rf-15858-"));
  const memRoot = dirname(memoryDirectory(proj));
  try {
    mkdirSync(join(proj, "docs"), { recursive: true });
    writeFileSync(join(proj, "docs/TDD.md"), "# TDD\n".repeat(3000));
    writeFileSync(join(proj, "docs/PRD.md"), "# PRD\n");
    writeFileSync(join(proj, "README.md"), "# README\n");
    writeFileSync(join(proj, "src-edited.mjs"), "export const x = 1;\n");

    const summary = "# HANDOFF\n\n## TASK\nFix stop hook.\n\n## STATE\nDone.\n";
    const { record, file } = writeHandoff({ projectDir: proj, sessionId: "rf-15858", trigger: "manual-skill", summary, force: true });
    const want = readFirstPaths(record.summary, { projectDir: proj });
    ok("#15858: a handoff whose summary never mentions TDD.md does not require it",
      !want.some(p => /TDD\.md|PRD\.md|README\.md/.test(p)), JSON.stringify(want));
    ok("#15858: project_current_state.md is still required",
      want.some(p => p.endsWith("project_current_state.md")), JSON.stringify(want));
    rmSync(file, { force: true });

    const withEdited = readFirstPaths(record.summary, { projectDir: proj, edited: ["src-edited.mjs", "missing.mjs"] });
    ok("#15858: session-edited files are included when they exist",
      withEdited.includes("src-edited.mjs") && !withEdited.includes("missing.mjs"), JSON.stringify(withEdited));

    const many = Array.from({ length: 10 }, (_, i) => {
      const f = `note-${i}.md`;
      writeFileSync(join(proj, f), "x");
      return `- ${f}`;
    }).join("\n");
    const capped = readFirstPaths(`## READ FIRST\n${many}`, { projectDir: proj });
    ok("#15858: the default cap holds (6 max)", capped.length === 6, JSON.stringify(capped));
  } finally {
    rmSync(proj, { recursive: true, force: true });
    rmSync(memRoot, { recursive: true, force: true });
  }
}

rmSync(dir, { recursive: true, force: true });
console.log(fail ? `\n${pass} passed, ${fail} FAILED` : `\nALL PASS (${pass})`);
process.exit(fail ? 1 : 0);
