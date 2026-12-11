// #15773: seats share one git author and an aligned seat branch carries main's whole log, so every
// seat commit carries `Trantor-Seat: <persona>:<project>`. The seat's name sits in the worktree's
// private git dir; the shared hook reads it, so the operator's checkout commits untouched.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";

export const SEAT_TRAILER = "Trantor-Seat";
export const SEAT_MARKER = "trantor-seat";
const HOOK_MARKER = "# Trantor seat trailer (#15773)";

export const PREPARE_COMMIT_MSG = `#!/bin/sh
${HOOK_MARKER}: a commit made in a seat worktree carries ${SEAT_TRAILER}: <persona>:<project>.
# The runner writes the seat's name into the worktree's private git dir; any checkout without
# that marker (the operator's own) commits untouched. A hook this one replaced runs after it.
msg="$1"
marker="$(git rev-parse --git-dir 2>/dev/null)/${SEAT_MARKER}"
if [ -n "$msg" ] && [ -f "$marker" ]; then
  seat=$(head -n 1 "$marker" | tr -cd 'A-Za-z0-9_.:-')
  if [ -n "$seat" ] && ! grep -qxF "${SEAT_TRAILER}: $seat" "$msg"; then
    git interpret-trailers --in-place --if-exists addIfDifferent --trailer "${SEAT_TRAILER}: $seat" "$msg" || exit $?
  fi
fi
if [ -x "$0.trantor-original" ]; then exec "$0.trantor-original" "$@"; fi
exit 0
`;

function gitOut(args, cwd) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 8000 });
  return r.status === 0 ? String(r.stdout || "").trim() : "";
}

export const seatName = (agent, project) => `${agent}:${project}`;

// Writes the marker and makes sure the effective prepare-commit-msg hook is ours. A hooks dir
// outside the git common dir (core.hooksPath into a tracked folder) is the project's own: we only
// report whether it already ships the hook, never write into someone's checkout.
export function stampSeatTrailer(seatDir, { agent, project }) {
  const gitDir = gitOut(["rev-parse", "--path-format=absolute", "--git-dir"], seatDir);
  const common = gitOut(["rev-parse", "--path-format=absolute", "--git-common-dir"], seatDir);
  if (!gitDir || !common) return { ok: false, reason: `${seatDir} is not a git worktree` };
  if (gitDir === common) return { ok: false, reason: `${seatDir} is the main checkout, not a seat worktree` };
  const seat = seatName(agent, project);
  if (!/^[A-Za-z0-9_.-]+:[A-Za-z0-9_.-]+$/.test(seat)) return { ok: false, reason: `seat name ${seat} is not stampable` };
  writeFileSync(join(gitDir, SEAT_MARKER), seat + "\n");

  const rel = gitOut(["rev-parse", "--git-path", "hooks/prepare-commit-msg"], seatDir);
  const hook = isAbsolute(rel) ? rel : resolve(seatDir, rel);
  const current = existsSync(hook) ? readFileSync(hook, "utf8") : "";
  if (current.includes(HOOK_MARKER)) {
    if (current === PREPARE_COMMIT_MSG || !hook.startsWith(common + sep)) return { ok: true, seat, hook, installed: false };
  } else if (!hook.startsWith(common + sep)) {
    return { ok: false, seat, hook, reason: `core.hooksPath ${dirname(hook)} has no Trantor seat hook; commits stay unattributed` };
  }
  mkdirSync(dirname(hook), { recursive: true });
  const backup = `${hook}.trantor-original`;
  if (current && !current.includes(HOOK_MARKER)) {
    if (existsSync(backup)) return { ok: false, seat, hook, reason: `${backup} already exists; preserve it before the seat hook can chain` };
    renameSync(hook, backup);
  }
  const temp = `${hook}.${process.pid}.tmp`;
  writeFileSync(temp, PREPARE_COMMIT_MSG, { mode: 0o755 });
  renameSync(temp, hook);
  return { ok: true, seat, hook, installed: true };
}
