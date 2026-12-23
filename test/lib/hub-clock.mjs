// A clock the test can move inside a hub it spawns: pass `env` to startTestHub, then call `advance`.
import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const PRELOAD = `import { readFileSync } from "node:fs";
const real = Date.now;
Date.now = () => { try { return real() + Number(readFileSync(process.env.TEST_CLOCK, "utf8")); } catch { return real(); } };`;

export function hubClock(dir) {
  const preload = join(dir, "clock.mjs"), file = join(dir, "offset");
  let offset = 0;
  // Renamed into place: the hub must never read a half-written clock and jump back in time.
  const save = () => { writeFileSync(`${file}.next`, String(offset)); renameSync(`${file}.next`, file); };
  writeFileSync(preload, PRELOAD);
  save();
  return { env: { TEST_CLOCK: file, NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` }, advance: ms => { offset += ms; save(); } };
}
