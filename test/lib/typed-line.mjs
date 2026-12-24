// What the shell of a pane does with a line typed into it: reads the file it names, which is then gone.
import { readFileSync, rmSync } from "node:fs";

export function readTyped(line) {
  const file = /^\. '?([^']+)'?$/.exec(line)?.[1];
  if (!file) return line;
  const text = readFileSync(file, "utf8");
  rmSync(file);
  return text.slice(text.indexOf("\n") + 1);
}
