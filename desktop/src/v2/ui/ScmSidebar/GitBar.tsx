import { Icon as UIIcon } from "../Icon";
// #14730 Step 2: Developer mode's git bar on the operator's checkout: pull, push, new branch and switch.
// Every action first re-reads the checkout and refuses when the branch, HEAD or the changed files moved
// since the operator looked, so a click never acts on a checkout the operator has not seen.
import { useState } from "react";
import { ArrowDown, ArrowUp, GitBranch as GitBranchIcon, GitBranchPlus } from "lucide-react";
import { Button } from "../Button";
import { Dialog } from "../Dialog";
import { Input } from "../Input";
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

function CountChip({ count, tone, onAccent = false }: { count: number; tone: "warn" | "accent"; onAccent?: boolean }) {
  const style = onAccent
    ? "bg-[var(--v2-on-accent)]/20 text-[var(--v2-on-accent)]"
    : tone === "warn"
      ? "bg-[var(--v2-warn-soft)] text-[var(--v2-warn)]"
      : "bg-[var(--v2-accent-soft)] text-[var(--v2-accent-text)]";
  return (
    <span data-count={count} className={`v2-mono inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full px-1 text-v2-micro font-semibold tabular-nums leading-none ${style}`}>
      {count}
    </span>
  );
}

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
    if (branches !== null) { setBranches(null); return; }
    setError(null);
    setCreating(false);
    void scopeBranches(project, scope).then(list => setBranches(list.branches.filter(b => !b.remote && !b.current))).catch(e => setError(e instanceof Error ? e.message : String(e)));
  };

  const behind = snap.behind ?? 0;
  const ahead = snap.ahead ?? 0;
  const working = busy ? "Working" : null;
  const pushReason = working ?? (snap.upstream && ahead === 0 ? "Nothing to push" : null);
  const pullReason = working ?? (!snap.upstream ? "This branch has no upstream to pull from" : null);
  const nameReason = working ?? (!name.trim() ? "Name the branch first" : /\s/.test(name.trim()) ? "A branch name has no spaces" : null);
  const pullPrimary = !pullReason && behind > 0;
  const pushPrimary = !pushReason && !pullPrimary && (ahead > 0 || !snap.upstream);
  const branchTone = behind > 0 ? "text-[var(--v2-warn)]" : ahead > 0 ? "text-[var(--v2-accent-text)]" : "text-[var(--v2-ok)]";
  const actionClass = "w-full min-w-0 whitespace-nowrap !gap-1 !px-1.5 !text-v2-small";
  const activeBranchClass = "!border-[var(--v2-accent-text)] !bg-[var(--v2-accent-soft)] !text-[var(--v2-text)]";
  return (
    <div data-git-bar className="flex flex-col gap-1.5 border-b border-[var(--v2-edge-soft)] px-3 py-2">
      <div data-git-actions className="grid grid-cols-2 auto-rows-fr gap-1.5">
        <Button data-git-action="pull" variant={pullPrimary ? "primary" : "secondary"} disabledReason={pullReason} disabledReasonPlacement="tooltip"
          aria-label={behind > 0 ? `Pull (${behind} behind)` : undefined}
          title={behind > 0 ? `Pull ${behind} ${behind === 1 ? "commit" : "commits"}, fast-forward only` : "Pull, fast-forward only"}
          icon={<UIIcon icon={ArrowDown} size={14} aria-hidden className={pullPrimary ? undefined : behind > 0 ? "text-[var(--v2-warn)]" : "text-[var(--v2-accent-text)]"} />}
          onClick={pull} className={actionClass}>
          <span className="inline-flex min-w-0 max-w-full items-center gap-1">
            <span className="truncate">Pull</span>
            {behind > 0 && <CountChip count={behind} tone="warn" onAccent={pullPrimary} />}
          </span>
        </Button>
        <Button data-git-action="push" variant={pushPrimary ? "primary" : "secondary"} disabledReason={pushReason} disabledReasonPlacement="tooltip"
          aria-label={ahead > 0 ? `Push (${ahead} ahead)` : undefined}
          title={ahead > 0 ? `Push ${ahead} ${ahead === 1 ? "commit" : "commits"} to ${snap.upstream ?? "upstream"}` : "Push to the upstream"}
          icon={<UIIcon icon={ArrowUp} size={14} aria-hidden className={pushPrimary ? undefined : "text-[var(--v2-accent-text)]"} />}
          onClick={push} className={actionClass}>
          <span className="inline-flex min-w-0 max-w-full items-center gap-1">
            <span className="truncate">Push</span>
            {ahead > 0 && <CountChip count={ahead} tone="accent" onAccent={pushPrimary} />}
          </span>
        </Button>
        <Button data-git-action="new-branch" variant={creating ? "secondary" : "quiet"} aria-expanded={creating} disabledReason={working} disabledReasonPlacement="tooltip"
          title="Create a new branch from the current checkout"
          icon={<UIIcon icon={GitBranchPlus} size={14} aria-hidden className="text-[var(--v2-accent-text)]" />}
          onClick={() => { setBranches(null); setCreating(c => !c); }} className={`${actionClass} ${creating ? activeBranchClass : ""}`}>
          <span className="block truncate">New branch</span>
        </Button>
        <Button data-git-action="switch" variant={branches !== null ? "secondary" : "quiet"} aria-expanded={branches !== null} disabledReason={working} disabledReasonPlacement="tooltip"
          title="Switch to another local branch"
          icon={<UIIcon icon={GitBranchIcon} size={14} aria-hidden className={branchTone} />}
          onClick={openSwitch} className={`${actionClass} ${branches !== null ? activeBranchClass : ""}`}>
          <span className="block truncate">Switch branch</span>
        </Button>
      </div>
      {creating && (
        <div className="flex flex-col gap-1.5">
          <Input id="v2-new-branch" label="New branch name" value={name} onChange={e => setName(e.target.value)} placeholder={`from ${snap.branch || "HEAD"}`}
            onKeyDown={e => { if (e.key === "Enter" && !nameReason) create(); if (e.key === "Escape") setCreating(false); }} className="v2-mono" />
          <Button data-git-action="create" variant="primary" disabledReason={nameReason} disabledReasonPlacement="tooltip" onClick={create} className="w-full">Create and switch</Button>
        </div>
      )}
      {branches && (
        <div data-branch-list className="flex flex-col">
          {branches.length === 0 && <div className="text-v2-body text-[var(--v2-muted)]">No other local branch.</div>}
          {branches.map(b => (
            <Button key={b.name} variant="quiet" data-switch-to={b.name} disabledReason={working} disabledReasonPlacement="tooltip" title={b.worktree ? `Checked out in ${b.worktree}` : `Switch to ${b.name}`}
              onClick={() => { setBranches(null); switchTo(b.name, "ask"); }} className="v2-mono justify-start">{b.name}</Button>
          ))}
        </div>
      )}
      {dirty && <Dialog title="Uncommitted changes" data-dirty-choice onClose={() => setDirty(null)}
        footer={<><Button data-dialog-cancel data-dirty="cancel" onClick={() => setDirty(null)}>Cancel</Button><Button data-dirty="stash" disabledReason={working} onClick={() => switchTo(dirty.name, "stash")}>Stash them</Button><Button variant="primary" data-dirty="bring" disabledReason={working} onClick={() => switchTo(dirty.name, "bring")}>Bring changes</Button></>}>
        <div className="text-v2-body text-[var(--v2-text-2)]">{dirty.reason || "You have uncommitted changes."} Switch to {dirty.name} how?</div>
      </Dialog>}
      {error && <div role="alert" className="text-v2-body text-[var(--v2-bad)]">{error}</div>}
      {notice && <div role="status" className="text-v2-body text-[var(--v2-muted)]">{notice}</div>}
    </div>
  );
}
