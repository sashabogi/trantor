// A terminal drops a typed line of 1024 characters or more while the pane's shell still loads (#17989).
// So the command waits in a file, and the line typed into the pane only names it.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { shellQuote } from "../bin/crew/core.mjs";

const folder = bus => join(bus, "typed");
const fileOf = (name, bus) => join(folder(bus), `${name.replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 40)}-${createHash("sha256").update(name).digest("hex").slice(0, 12)}.sh`);

/**
 * Writes the command down and gives the short line that runs it in the pane's own shell, so the agent stays in front.
 * The shell removes the file as it reads it: a line typed twice runs once. One file per name, so nothing piles up.
 */
export function typedCommand(name, bus, command) {
  const file = fileOf(name, bus), temporary = `${file}.${process.pid}.tmp`;
  mkdirSync(folder(bus), { recursive: true, mode: 0o700 });
  writeFileSync(temporary, `command rm -f ${shellQuote(file)}\n${command}\n`, { mode: 0o600 });
  renameSync(temporary, file);
  return `. ${shellQuote(file)}`;
}

/** No shell has read the command yet. */
export const unreadCommand = (name, bus) => existsSync(fileOf(name, bus));
