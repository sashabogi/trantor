#!/usr/bin/env node
// trantor — detached BATON-PASS worker, spawned by the heartbeat at the context warn threshold: writes
// a whole-session handoff, spawns a fresh session, arms the baton-close watcher. Detached so the
// scrooge summary never blocks a tool call; the heartbeat passes in the window id + tty it holds.
// Args: <projectDir> <sessionId> <transcriptPath> [trigger] [originalWindowId] [originalTty]
import { readConfig, writeHandoff, pingBus, maybeSpawn, armBatonClose } from "./lib/handoff.mjs";
import { resolveProject } from "../lib/project.mjs";
import { terminalBaton } from "./lib/terminal-handoff.mjs";
import { basename } from "node:path";

const [, , projectDir = process.cwd(), sessionId = "", transcript = "", trigger = "context-warn", windowId = "", tty = ""] = process.argv;
try {
  const conf = readConfig();
  const projectName = resolveProject(projectDir);
  const result = writeHandoff({ projectDir, projectName, sessionId, transcript, trigger });   // auto path — honors the hub storm guard
  if (result.skipped) { process.stderr.write(`[trantor] handoff SKIPPED by storm-guard (${result.reason}; ${result.sinceSec ?? "?"}s since last) — no fresh window spawned\n`); process.exit(0); }
  const { file, record } = result;
  process.stderr.write(`[trantor] baton handoff written: ${file}\n`);
  await pingBus(projectName, record.id, conf);
  // The handoff file goes in: a pane baton cannot be driven without it (#8089).
  if (await terminalBaton(projectDir, file, { conf, writeOnly: process.argv.includes("--write-only") }) || maybeSpawn(projectDir, conf, file)) {           // open the fresh session that takes over
    // AUTO baton: close the original ONLY when config.autoCloseOriginal is true; an auto-close must
    // never kill an in-flight session, so the default leaves the original alive. A pane baton
    // replaces its own pane and resolves no window, so there is nothing here to arm.
    const armed = windowId ? armBatonClose(file, windowId, tty, conf, { auto: true }) : false;
    process.stderr.write(`[trantor] fresh session spawned${armed ? ` · baton-close armed for window ${windowId}` : " · original window left alive (auto-close off by default)"}\n`);
  } else {
    // #8089's second half: this used to be an `if` with no `else`, so a declined spawn printed
    // NOTHING. The record was written, no successor came, and the only evidence was a handoff stuck
    // at `written`. A path that decides not to act still has to say so.
    process.stderr.write(`[trantor] NO successor session opened for ${projectName} — handoff ${basename(file)} is written but unclaimed; open one to take over\n`);
  }
} catch (e) {
  process.stderr.write(`[trantor] handoff-now error: ${e?.message || e}\n`);
}
process.exit(0);
