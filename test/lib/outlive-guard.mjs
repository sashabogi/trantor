// #17965: a suite killed outright runs none of its own cleanup, so a small shell waits for it to be
// gone and cleans up. It stays outside the run's mark, or a tree stop would end it before it did.
import { spawn } from "node:child_process";
import { MARKS_VAR } from "../../lib/process-tree.mjs";

// Does nothing when the suite already removed `folder` itself.
const GUARD = 'owner=$1 folder=$2 other=$3; shift 3; while kill -0 "$owner" 2>/dev/null; do sleep 1; done; [ -d "$folder" ] || exit 0; "$@" >/dev/null 2>&1; rm -rf -- "$folder" "$other"';

export function cleanUpWhenGone({ folder, other = "", stop = ["true"], env = process.env }) {
  const quiet = { ...env };
  delete quiet[MARKS_VAR];
  spawn("/bin/sh", ["-c", GUARD, "guard", String(process.pid), folder, other, ...stop],
    { detached: true, stdio: "ignore", env: quiet }).unref();
}
