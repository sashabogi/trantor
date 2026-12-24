// One `trantor open` per project at a time, whoever asks for it (#17989), and a note of the launch it typed.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { shellQuote } from "../bin/crew/core.mjs";
import { holdFileLock, lockHolder } from "./file-lock.mjs";

// Callers cut an open off after 120 s. Waiting ends before that, so the reason is still told.
const WAIT_MS = 90_000;
const folder = bus => join(bus, "open-locks");
const lockOf = (project, bus) => join(folder(bus), project);
const noteOf = (project, bus) => join(folder(bus), `${project}.launch`);

/** Runs work while no other open of this project does. Throws, with nothing started, when another one does not end. */
export async function withOpenLock(project, bus, work, { waitMs = Number(process.env.TRANTOR_OPEN_WAIT_MS) || WAIT_MS, say = console.error } = {}) {
  mkdirSync(folder(bus), { recursive: true, mode: 0o700 });
  const release = await holdFileLock(lockOf(project, bus), { waitMs, onWait: holder => say(`— another open of ${project} (process ${holder.pid}) is at work: waiting for it —`) });
  if (!release) {
    throw new Error(`trantor open: another open of ${project} (process ${lockHolder(lockOf(project, bus))?.pid ?? "unknown"}) has not finished after ${Math.round(waitMs / 1000)} s. Nothing was started. Look at the project's pane, then try again.`);
  }
  try { return await work(); } finally { release(); }
}

export const openAtWork = (project, bus) => lockHolder(lockOf(project, bus));

/** Written before a launch is typed: the pane shows nothing of it until its shell has loaded. */
export function noteLaunch(project, bus, pane) {
  mkdirSync(folder(bus), { recursive: true, mode: 0o700 });
  writeFileSync(noteOf(project, bus), JSON.stringify({ pane, at: Date.now() }), { mode: 0o600 });
}

/** Typed behind the launch: when the agent ends, for whatever reason, the pane's own shell forgets it. */
export function forgetCommand(project, bus, pane) {
  const note = shellQuote(noteOf(project, bus));
  return `command grep -qsF ${shellQuote(`"pane":${JSON.stringify(pane)}`)} ${note} && command rm -f ${note}`;
}

/** How long ago a launch was typed into this pane that has not shown itself yet, or null. */
export function launchAge(project, bus, pane) {
  try {
    const note = JSON.parse(readFileSync(noteOf(project, bus), "utf8"));
    return note.pane === pane ? Math.max(0, Date.now() - note.at) : null;
  } catch { return null; }
}

/** The session is up, or was ended on purpose: a pane that is empty from now on has been left. */
export const launchArrived = (project, bus) => rmSync(noteOf(project, bus), { force: true });
