#!/usr/bin/env node
// trantor PreCompact hook — cannot stop compaction, so it writes a whole-session handoff and (macOS,
// by default) prompts to open a FRESH session that takes over; the at-the-wall backstop behind
// the heartbeat's early warning (hooks/lib/handoff.mjs).
import { readConfig, writeHandoff, pingBus, maybeSpawn, armBatonClose, autoHandoffEnabled, manualContinueLine,
         contextUsage, alreadyHandedOff, markHandedOff, controllingTty, terminalWindowForTty } from "./lib/handoff.mjs";
import { resolveProject } from "../lib/project.mjs";
import { isHelperHost } from "../lib/helper-host.mjs";

function readStdin() {
  return new Promise(res => { let d = ""; process.stdin.setEncoding("utf8");
    process.stdin.on("data", c => (d += c)); process.stdin.on("end", () => res(d));
    setTimeout(() => res(d), 100); });
}

let noteLine = "";
try {
  const input = JSON.parse((await readStdin()) || "{}");
  if (isHelperHost(String(input.session_id || ""))) { process.stdout.write("{}"); process.exit(0); }   // #17989: it handed over already
  // input.cwd FIRST — every hook must derive the project the SAME way, or two hooks in one
  // session resolve two projects, two hubs, and half the work records where nobody reads.
  const projectDir = input.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd();
  const projectName = resolveProject(projectDir);
  const transcript = input.transcript_path || "";
  const trigger = input.trigger || "auto";
  const sessionId = input.session_id || "";
  const conf = readConfig();

  const { file, record } = writeHandoff({ projectDir, projectName, sessionId, transcript, trigger, force: true });   // at-wall backstop — must never be storm-guard-suppressed
  process.stderr.write(`[trantor] handoff written: ${file} (trigger=${trigger})\n`);

  await pingBus(projectName, record.id, conf);

  // Spawn a fresh session UNLESS the heartbeat early-warning already did so for this
  // window (shared guard). The handoff file is always refreshed above regardless.
  const cur = contextUsage(transcript, conf)?.tokens || 0;
  // CC 2.1.299 compacts an idle 200K+ session on its own before the prompt cache expires. The
  // changelog does not say whether PreCompact fires for it or what `trigger` it carries. Nobody is
  // at the keyboard then, so only the two known triggers may open a fresh session or a prompt; any
  // other value keeps the handoff file fresh and stops there.
  if (trigger !== "auto" && trigger !== "manual") {
    process.stderr.write(`[trantor] compaction trigger "${trigger}" is not auto/manual (idle compaction?) — handoff refreshed only, no fresh session\n`);
  } else if (alreadyHandedOff(sessionId, cur)) {
    process.stderr.write(`[trantor] fresh session already spawned for this window — handoff refreshed only\n`);
  } else if (!autoHandoffEnabled(conf)) {
    process.stderr.write(`[trantor] ${manualContinueLine(file)}\n`);
    noteLine = manualContinueLine(file);
  } else if (maybeSpawn(projectDir, conf)) {
    markHandedOff(sessionId, cur);
    // baton pass at the wall. Close THIS window ONLY when config.autoCloseOriginal is true: an auto
    // baton must never kill a session. The controlling tty is available here for that case.
    const tty = controllingTty();
    const windowId = tty ? terminalWindowForTty(tty) : "";
    const armed = windowId ? armBatonClose(file, windowId, tty, conf, { auto: true }) : false;
    process.stderr.write(`[trantor] fresh-session spawned (PreCompact)${armed ? ` · baton-close armed for window ${windowId}` : " · original window left alive (auto-close off by default)"}\n`);
  }
} catch (err) {
  process.stderr.write(`[trantor] precompact error: ${err?.message || err}\n`);
}
process.stdout.write(noteLine ? JSON.stringify({ systemMessage: noteLine }) : "{}");
process.exit(0);
