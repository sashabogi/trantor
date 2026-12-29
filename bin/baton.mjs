#!/usr/bin/env node
// `trantor handoff` — one-command manual baton. Discovers the current session's transcript, writes
// a whole-session handoff (auto-summary + verbatim in-flight tail), opens a fresh self-announcing
// session, and closes THIS window once it takes over. Run from inside the session you want to hand
// off. (The richer MODEL-authored handoff is the /trantor:handoff skill.)
import { readdirSync, statSync } from "node:fs";
import { join, basename, dirname } from "node:path";
import { homedir } from "node:os";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { checkHandoffArgs } from "./baton-args.mjs";
import { writeHandoff, spawnBaton, resolveHandoffSurface, armBaton, contextUsage, controllingTty, turnInFlight, lastRowMidTurn, armMaxMs, sessionProcessState, stdinCarriesMarkdown, hasOrchPane, paneSurfaceEnv } from "../hooks/lib/handoff.mjs";
import { loadPendingHandoff } from "../hooks/lib/handoff-claims.mjs";
import { handoffDir } from "../lib/project.mjs";
import { hostsSession } from "../lib/helper-host.mjs";

await checkHandoffArgs();

// #6074: the skill path (write-handoff.mjs) and this CLI path must share ONE resolution of which
// project this is and where the session lives. Both call resolveHandoffSurface; the name comes
// from the session's registration (TRANTOR_ORCH / RELAY_PROJECT / orch-sessions.txt) before the
// cwd — a subfolder cwd never renames the project.
const cwd = process.cwd();
const resolved = resolveHandoffSurface({ projectDir: process.env.CLAUDE_PROJECT_DIR || cwd, sessionId: process.env.CLAUDE_SESSION_ID || "" });
const project = resolved.project;
// #6218 — the transcript is found under the RESOLVED session directory (CLAUDE_PROJECT_DIR, the
// dir the session was launched in — how Claude itself names ~/.claude/projects), never a shell
// cwd that cd'd somewhere else: a handoff record must carry the transcript it was written from.
const sessionDir = resolved.projectDir;

// #17989: the app asks this before it ends a pane. "helpers hosted" means the successor is open already.
if (process.argv.includes("--beside-helpers")) {
  const pending = loadPendingHandoff(project, { claim: false });
  if (!pending) { console.error(`no pending handoff for ${project}`); process.exit(1); }
  const driver = join(dirname(fileURLToPath(import.meta.url)), "baton-pane.mjs");
  const ran = spawnSync(process.execPath, [driver, "--project", sessionDir, "--handoff", join(handoffDir(), `${pending.id}.json`), "--only-with-helpers"], { stdio: "inherit" });
  process.exit(ran.status ?? 1);
}

// Model-authored handoffs ride THIS binary too — always the global install's CURRENT code, never
// the plugin-cache copy a session booted with (the stale-0.18.20 bug). Markdown on stdin means
// "here is the handoff", so forward to write-handoff.mjs in the SAME package; --latest forwards too.
// What counts as markdown, and why /dev/null must not: stdinCarriesMarkdown in hooks/lib (#8459).
if (stdinCarriesMarkdown() || process.argv.includes("--latest")) {
  const helper = join(dirname(fileURLToPath(import.meta.url)), "write-handoff.mjs");
  const child = spawn(process.execPath, [helper, ...process.argv.slice(2)], { stdio: ["inherit", "inherit", "inherit"] });
  child.on("exit", (c) => process.exit(c ?? 1));
  child.on("error", () => process.exit(1));
} else {
  autoBaton();
}

// The active session's transcript = newest *.jsonl directly in the session dir's Claude dir
// (~/.claude/projects/<sessionDir-with-slashes-as-dashes>/), excluding the subagents/ subtree.
function findTranscript() {
  const dashed = sessionDir.replace(/\//g, "-");
  const base = join(homedir(), ".claude", "projects");
  let best = "", bestM = 0;
  let dirs = []; try { dirs = readdirSync(base).filter(d => d === dashed || d.endsWith(dashed)); } catch {}
  for (const d of dirs) {
    let ents = []; try { ents = readdirSync(join(base, d)); } catch {}
    for (const f of ents) {
      if (!f.endsWith(".jsonl") || hostsSession(basename(f, ".jsonl"))) continue;
      try { const m = statSync(join(base, d, f)).mtimeMs; if (m > bestM) { best = join(base, d, f); bestM = m; } } catch {}
    }
  }
  return best;
}

function autoBaton() {
  const transcript = findTranscript();
  // The transcript's filename IS the writing session's id — record it, or an orchestrator-thread
  // handoff carries no writer and the baton-hold + map-follow logic in sessionstart.mjs can't fire.
  const sessionId = transcript ? basename(transcript, ".jsonl") : "";
  // #6528: WHO pulled the trigger. A TTY stdin is a human typing it; the app chain (handoff_now)
  // and hooks spawn this with piped stdio. Only the typed command keeps the storm-guard bypass
  // (manual = intentional); every invoked path goes through the boundary gate like an auto handoff.
  // --reason rides through from the app so the record names the real trigger, not "manual-cli".
  const reasonArg = (() => {
    const i = process.argv.indexOf("--reason");
    const v = i >= 0 ? String(process.argv[i + 1] || "").trim() : "";
    return v && !v.startsWith("--") ? v : "";
  })();
  const operatorTyped = !!process.stdin.isTTY;
  const trigger = reasonArg || "manual-cli";
  // --force: the hard-cap leg (#6528). The app's boundary wait timed out (or an operator typed it
  // mid-turn on purpose) — write NOW, gate or no gate, and say that is what happened. Without it,
  // a turn still in flight ARMS instead of writing: no record, no spawn, and the session's own
  // Stop hook fires the baton at the boundary, where the summary describes finished work.
  const force = process.argv.includes("--force");
  // #6668: a transcript whose session has NO live process is at its boundary, whatever its last
  // row says. The 09-07 12:35 chain armed on a session that had exited at 12:16 (its tail was a
  // tool_result "Connection closed"), then sat in the 17-minute boundary wait for a Stop hook no
  // process would ever run. Write now; the record describes a session that is over.
  const processState = sessionProcessState(sessionId);
  if (processState === "dead") console.log(`session ${sessionId} has no live process — at its boundary, writing now`);
  // Helpers keep running through a handoff in a pane, the app's and the typed one; then only the turn itself counts (#17989).
  const helpersKept = process.env.TRANTOR_HELPERS_KEPT === "1" || !!paneSurfaceEnv() || hasOrchPane(project);
  if (!force && processState !== "dead" && (helpersKept ? lastRowMidTurn(transcript) : turnInFlight(transcript))) {
    armBaton(sessionId, {
      projectDir: cwd,
      transcript, reason: trigger, windowId: "", tty: controllingTty(),
      tokens: contextUsage(transcript)?.tokens || 0, helpersKept,
      writeOnly: process.argv.includes("--write-only"),
    });
    console.log(`⏸ handoff armed — it fires when this turn finishes (hard cap ${Math.round(armMaxMs() / 60000)}m: the next tool boundary fires it). No record written yet.`);
    process.exit(0);
  }
  const { file } = writeHandoff({ projectDir: cwd, sessionId, transcript, trigger, force: true, projectName: project });   // the command itself is the operator's intent: it bypasses the storm guard; --force only skips the turn-boundary gate above (#6528)   // operator-typed = intentional, bypass the storm guard
  console.log(`📋 handoff saved for ${project}: ${file}`);
  // --write-only: the in-app flow (#5509). The app ends the pane's session itself and reopens it
  // through `trantor open`, which claims this handoff — a Terminal window here would be exactly the
  // wrong surface, so the flag writes, announces, and stops.
  if (process.argv.includes("--write-only")) {
    console.log(`🔄 write-only: no window spawned — the pane takeover (trantor open) claims it next.`);
    process.exit(0);
  }
  const { spawned, armed, windowId } = spawnBaton({ projectDir: cwd, handoffFile: file });
  console.log(spawned
    ? `🔄 baton: a fresh session is opening (it'll recap the handoff)${armed ? ` — this window (${windowId}) closes once it takes over` : " — couldn't detect this window; close it yourself once the new one is up"}`
    : `handoff saved, but couldn't spawn a fresh session (non-macOS or spawn disabled) — open a new session here to take over`);
}
