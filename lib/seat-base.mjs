// #17811: main moves while a seat works. A follow-up on the same card must not stop the seat for that.
import { run } from "./harvest.mjs";

const contains = (dir, base, head = "HEAD") => run(dir, ["merge-base", "--is-ancestor", base, head]).ok;

/// The newest commit the seat's branch shares with main: what its work started from.
export function startedFrom(dir, mainHead) {
  return (mainHead && run(dir, ["merge-base", "HEAD", mainHead]).out) || mainHead;
}

/// Brings a published base into a branch that carries unfinished work. Null means "not this case":
/// the base is not on the published branch, so the caller's own rules decide. A refusal changes nothing.
export function carryPublishedBase({ dir, branch, base, publishedHead }) {
  const tip = () => run(dir, ["rev-parse", "HEAD"]).out;
  if (contains(dir, base)) return { ok: true, to: tip(), parked: "" };
  if (!publishedHead || !contains(dir, base, publishedHead)) return null;
  const trial = run(dir, ["merge-tree", "--write-tree", "--name-only", "--no-messages", "HEAD", base]);
  if (!trial.ok) {
    const files = trial.out.split("\n").slice(1).filter(Boolean);
    return { ok: false, reason: files.length
      ? `base ${base} conflicts with the work on ${branch} in ${files.join(", ")}; the branch is unchanged`
      : `could not try the merge of ${base}: ${trial.err || trial.out}` };
  }
  const merge = run(dir, ["merge", "--no-edit", "-m", `Bring ${branch} up to ${base.slice(0, 12)}`, base]);
  if (!merge.ok) {
    run(dir, ["merge", "--abort"]);
    return { ok: false, reason: `could not merge ${base} into ${branch}: ${merge.err || merge.out}` };
  }
  return { ok: true, to: tip(), parked: "", merged: true };
}

export const mergedNote = "The runner merged this base into your branch, without conflicts. Go on with your work.\n";
