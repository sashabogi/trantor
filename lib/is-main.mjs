// #17516: a globally linked install starts its scripts through a symlink; node keeps argv[1] as spelled but hands the
// module a realpath'd import.meta.url, so a plain compare skipped main() and the balances collector exited 0 silently.
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const canonical = path => { try { return realpathSync(path); } catch { return resolve(path); } };

/** True when the module at `url` (the caller's own import.meta.url) is the script node was asked to run. */
export function isMain(url, argv1 = process.argv[1]) {
  if (!argv1) return false;
  return canonical(argv1) === canonical(fileURLToPath(url));
}
