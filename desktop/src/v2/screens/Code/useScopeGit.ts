// One scope's git state for the Code screen (#13988): a seat's worktree or the project's main
// checkout, both through git_panel (the checkout by scope "project", #13988 drill).
// #14344: the read itself lives in scopeGitStore, shared by everything that watches this scope.
import { useCallback, useEffect, useRef, useState } from "react";
import { keepSame } from "../../../shared/keepSame";
import type { GitLandedCommit, GitLineCount, GitLogEntry, GitStatusEntry } from "../../../features/code/gitApi";
import { subscribeScopeGit, type ScopeGitSubscription } from "./scopeGitStore";

export type ScopeSnapshot = {
  /** null is the project checkout. */
  scope: string | null;
  /** null only on a detached HEAD. */
  branch: string | null;
  upstream: string | null;
  remote: string | null;
  ahead: number | null;
  behind: number | null;
  status: GitStatusEntry[];
  counts: GitLineCount[];
  log: GitLogEntry[];
  /** #14697: commits that landed since the operator last looked; absent when no reference was sent. */
  landed?: GitLandedCommit[];
  /** more commits landed than the read lists */
  landedMore?: boolean;
  /** a seat's worktree; false is the main checkout, whose push/discard policy comes from the shell mode. */
  seatBacked: boolean;
  readAt: number;
};

export type ScopeState =
  | { kind: "loading" }
  | { kind: "error"; reason: string }
  | { kind: "ok"; snap: ScopeSnapshot };

export type ScopeGit = { state: ScopeState; refresh: () => void };

// Sidebar subscribers only need content changes. Clock and operation views still receive every read.
function unchanged(previous: ScopeState, next: ScopeState): boolean {
  if (previous.kind === "ok" && next.kind === "ok") {
    return keepSame(previous.snap, { ...next.snap, readAt: previous.snap.readAt }) === previous.snap;
  }
  return keepSame(previous, next) === previous;
}

export function useScopeGit(project: string, scope: string | null, updates: "everyRead" | "changes" = "everyRead"): ScopeGit {
  const [state, setState] = useState<ScopeState>({ kind: "loading" });
  const sub = useRef<ScopeGitSubscription | null>(null);
  const refresh = useCallback(() => sub.current?.refresh(), []);
  useEffect(() => {
    let previous: ScopeState = { kind: "loading" };
    setState(previous);
    const joined = subscribeScopeGit(project, scope, next => {
      if (updates === "changes" && unchanged(previous, next)) return;
      previous = next;
      setState(next);
    });
    sub.current = joined;
    return () => { joined.unsubscribe(); if (sub.current === joined) sub.current = null; };
  }, [project, scope, updates]);
  return { state, refresh };
}
