// #14730 Step 2: Developer mode's git bar on the operator's checkout: pull, push, new branch and switch.
// Every action first re-reads the checkout and refuses when the branch, HEAD or the changed files moved
// since the operator looked, so a click never acts on a checkout the operator has not seen.
import { useState } from "react";
import { Button } from "../Button";
import {
  scopeBranchCreate, scopeBranches, scopeBranchSwitch, scopePanel, scopePull, scopePush,
  type GitBranch, type GitDirtySwitch, type GitScopeArg,
} from "../../screens/Code/scopeGitApi";
import type { GitPanelSnapshot } from "../../../features/code/gitApi";

/** The part of a checkout read the bar acts on; a scope snapshot's branch is null before git answers. */
type CheckoutRead = Pick<GitPanelSnapshot, "log" | "status" | "upstream" | "ahead" | "behind"> & { branch: string | null };

/** What the operator saw: the branch, HEAD and the changed paths. */
export type SeenCheckout = { branch: string; head: string | null; status: string[] };

export const seenOf = (snap: Pick<CheckoutRead, "branch" | "log" | "status">): SeenCheckout => ({
  branch: snap.branch ?? "",
  head: snap.log[0]?.sha ?? null,
  status: snap.status.map(entry => `${entry.x}${entry.y} ${entry.path}`).sort(),
});

export const STALE_CHECKOUT = "The checkout changed since you looked. It has been re-read; check it and try again.";

/** null when the checkout is still what the operator saw, else the reason to refuse. */
export function checkoutMoved(seen: SeenCheckout, now: SeenCheckout): string | null {
  if (seen.branch !== now.branch) return `${STALE_CHECKOUT} (branch is now ${now.branch || "detached"})`;
  if (seen.head !== now.head) return `${STALE_CHECKOUT} (HEAD moved)`;
  if (seen.status.join("\n") !== now.status.join("\n")) return `${STALE_CHECKOUT} (changed files differ)`;
  return null;
}

/** Re-read the checkout and throw when it is no longer what the operator saw. */
export async function stillTrue(project: string, scope: GitScopeArg, seen: SeenCheckout): Promise<void> {
  const moved = checkoutMoved(seen, seenOf(await scopePanel(project, scope)));
  if (moved) throw new Error(moved);
}

type Dirty = { name: string; reason: string };

export function GitBar({ project, scope, snap, onMutated }: {
  project: string; scope: GitScopeArg; snap: CheckoutRead; onMutated: () => void;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [branches, setBranches] = useState<GitBranch[] | null>(null);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [dirty, setDirty] = useState<Dirty | null>(null);
  const seen = seenOf(snap);

  const run = (label: string, act: () => Promise<string | null | void>) => {
    setBusy(label);
    setError(null);
    setNotice(null);
    void stillTrue(project, scope, seen)
      .then(act)
      .then(done => { if (done) setNotice(done); })
      .catch(e => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => { setBusy(null); onMutated(); });
  };

  const pull = () => run("pull", async () => {
    const result = await scopePull(project, scope, "ff");
    if (result.status === "diverged") throw new Error(result.reason || "The branch has diverged from its upstream; pull cannot fast-forward");
    return result.status === "upToDate" ? "Already up to date" : null;
  });
  const push = () => run("push", async () => { await scopePush(project, scope); });
  const create = () => {
    const next = name.trim();
    run("create", async () => {
      await scopeBranchCreate(project, scope, next);
      const result = await scopeBranchSwitch(project, scope, next, "bring");
      if (result.status !== "done") throw new Error(result.reason);
      setCreating(false);
      setName("");
    });
  };
  const switchTo = (target: string, mode: GitDirtySwitch) => run("switch", async () => {
    const result = await scopeBranchSwitch(project, scope, target, mode);
    if (result.status === "dirty") { setDirty({ name: target, reason: result.reason }); return; }
    setDirty(null);
    if (result.status !== "done") throw new Error(result.reason);
  });
  const openSwitch = () => {
    setError(null);
    void scopeBranches(project, scope).then(list => setBranches(list.branches.filter(b => !b.remote && !b.current))).catch(e => setError(e instanceof Error ? e.message : String(e)));
  };

  const working = busy ? "Working" : null;
  const pushReason = working ?? (snap.upstream && snap.ahead === 0 ? "Nothing to push" : null);
  const pullReason = working ?? (!snap.upstream ? "This branch has no upstream to pull from" : null);
  const nameReason = working ?? (!name.trim() ? "Name the branch first" : /\s/.test(name.trim()) ? "A branch name has no spaces" : null);
  return (
    <div data-git-bar className="flex flex-col gap-1.5 px-3 pb-2">
      <div className="flex flex-wrap gap-1.5">
        <Button data-git-action="pull" disabledReason={pullReason} title="Pull, fast-forward only" onClick={pull}>Pull{snap.behind ? ` ↓${snap.behind}` : ""}</Button>
        <Button data-git-action="push" disabledReason={pushReason} title="Push to the upstream" onClick={push}>Push{snap.ahead ? ` ↑${snap.ahead}` : ""}</Button>
        <Button data-git-action="new-branch" disabledReason={working} onClick={() => setCreating(c => !c)}>New branch</Button>
        <Button data-git-action="switch" disabledReason={working} onClick={openSwitch}>Switch branch</Button>
      </div>
      {creating && (
        <div className="flex items-center gap-1.5">
          <label htmlFor="v2-new-branch" className="sr-only">New branch name</label>
          <input id="v2-new-branch" value={name} onChange={e => setName(e.target.value)} placeholder={`from ${snap.branch || "HEAD"}`}
            onKeyDown={e => { if (e.key === "Enter" && !nameReason) create(); if (e.key === "Escape") setCreating(false); }}
            className="v2-mono min-w-0 flex-1 rounded-lg border border-[var(--v2-edge-2)] bg-[var(--v2-panel-2)] px-2.5 py-1 text-v2-body text-[var(--v2-text)] outline-none" />
          <Button data-git-action="create" variant="primary" disabledReason={nameReason} onClick={create}>Create and switch</Button>
        </div>
      )}
      {branches && (
        <div data-branch-list className="flex flex-col">
          {branches.length === 0 && <div className="text-v2-body text-[var(--v2-muted)]">No other local branch.</div>}
          {branches.map(b => (
            <button key={b.name} type="button" data-switch-to={b.name} disabled={!!working} title={b.worktree ? `Checked out in ${b.worktree}` : `Switch to ${b.name}`}
              onClick={() => { setBranches(null); switchTo(b.name, "ask"); }}
              className="v2-hover v2-mono rounded-md border-0 bg-transparent px-2 py-1 text-left text-v2-body text-[var(--v2-text-2)] disabled:opacity-45">{b.name}</button>
          ))}
        </div>
      )}
      {dirty && (
        <div role="alertdialog" aria-label="Uncommitted changes" data-dirty-choice className="flex flex-col gap-1.5 rounded-lg border border-[var(--v2-edge-2)] p-2">
          <div className="text-v2-body text-[var(--v2-text-2)]">{dirty.reason || "You have uncommitted changes."} Switch to {dirty.name} how?</div>
          <div className="flex flex-wrap gap-1.5">
            <Button data-dirty="bring" disabledReason={working} onClick={() => switchTo(dirty.name, "bring")}>Bring changes</Button>
            <Button data-dirty="stash" disabledReason={working} onClick={() => switchTo(dirty.name, "stash")}>Stash them</Button>
            <Button data-dirty="cancel" onClick={() => setDirty(null)}>Cancel</Button>
          </div>
        </div>
      )}
      {error && <div role="alert" className="text-v2-body text-[var(--v2-bad)]">{error}</div>}
      {notice && <div role="status" className="text-v2-body text-[var(--v2-muted)]">{notice}</div>}
    </div>
  );
}
