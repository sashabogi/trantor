// Per-section open/closed persistence for the source control sidebar (#14044): one key under
// trantor.v2.scm per section, try/catch because storage can be blocked (private mode, webviews).
export const SCM_KEY_PREFIX = "trantor.v2.scm";

/** `fallback` is the state of a section the operator has not touched yet. */
export function readScmSectionOpen(section: string, fallback = true): boolean {
  try {
    const stored = localStorage.getItem(`${SCM_KEY_PREFIX}.${section}`);
    return stored === null ? fallback : stored !== "false";
  } catch { return fallback; }
}

export function writeScmSectionOpen(section: string, open: boolean): void {
  try { localStorage.setItem(`${SCM_KEY_PREFIX}.${section}`, String(open)); } catch { /* storage blocked: the choice lasts the session */ }
}

// #14630: the chat header's branch chip asks the sidebar to open its Branches and seats group.
const branchWatchers = new Set<() => void>();

/** Opens the Branches and seats group everywhere it shows, so the picked row is visible. */
export function revealBranches(): void {
  writeScmSectionOpen("branches", true);
  branchWatchers.forEach(wake => wake());
}

/** Calls `wake` when the Branches and seats group is asked to open; returns the call that stops it. */
export function watchBranches(wake: () => void): () => void {
  branchWatchers.add(wake);
  return () => { branchWatchers.delete(wake); };
}

export type ScmView = "changes" | "files" | "search";

/** #14344: which view the column shows; #14619 adds Search. */
export function readScmView(): ScmView {
  try {
    const stored = localStorage.getItem(`${SCM_KEY_PREFIX}.view`);
    return stored === "files" || stored === "search" ? stored : "changes";
  } catch { return "changes"; }
}

export function writeScmView(view: ScmView): void {
  try { localStorage.setItem(`${SCM_KEY_PREFIX}.view`, view); } catch { /* storage blocked: the choice lasts the session */ }
}
