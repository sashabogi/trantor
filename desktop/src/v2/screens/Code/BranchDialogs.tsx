import { useState } from "react";
import { Button } from "../../ui/Button";
import { Dialog } from "../../ui/Dialog";
import { Input } from "../../ui/Input";
import { scopeBranchCreate, type GitBranch, type GitDirtySwitch, type GitScopeArg } from "./scopeGitApi";
import { errorMessage, type BranchDialogState, type ErrorHandler } from "./useBranchOps";

export function CreateBranchDialog({ project, scope, sha, onClose, onCreated, onError }: {
  project: string; scope: GitScopeArg; sha?: string; onClose: () => void; onCreated: () => void; onError: ErrorHandler;
}) {
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const create = () => {
    setBusy(true);
    void scopeBranchCreate(project, scope, name.trim(), sha).then(() => { onCreated(); onClose(); })
      .catch(error => onError(errorMessage(error))).finally(() => setBusy(false));
  };
  return <Dialog title={sha ? `Create a branch at ${sha.slice(0, 7)}` : "Create branch"} onClose={onClose} dirty={!!name.trim()}
    footer={<><Button data-dialog-cancel onClick={onClose}>Cancel</Button><Button variant="primary" busy={busy} busyLabel="Creating…"
      disabledReason={!name.trim() ? "Enter a branch name" : busy ? "Creating branch" : null} onClick={create}>Create branch</Button></>}>
    <Input id="v2-new-branch" label="Branch name" aria-label="New branch name" value={name} onChange={event => setName(event.target.value)}
      onKeyDown={event => { if (event.key === "Enter" && name.trim() && !busy) create(); }} />
  </Dialog>;
}

function SwitchDialog({ branch, count, busy, onClose, onSwitch }: {
  branch: GitBranch; count: number; busy: boolean; onClose: () => void; onSwitch: (branch: GitBranch, dirty: GitDirtySwitch) => void;
}) {
  return <Dialog title={`Switch to ${branch.name}`} description="Uncommitted files" onClose={onClose}
    footer={<><Button data-dialog-cancel onClick={onClose}>Cancel</Button><Button busy={busy} disabledReason={busy ? "Switching" : null} onClick={() => onSwitch(branch, "stash")}>Stash and switch</Button><Button variant="primary" busy={busy} disabledReason={busy ? "Switching" : null} onClick={() => onSwitch(branch, "bring")}>Bring changes</Button></>}>
    <p className="m-0 text-v2-base leading-relaxed text-[var(--v2-text-2)]">Bring {count} changed path(s) to {branch.name}, or stash them with a message naming that branch.</p>
  </Dialog>;
}

function RenameDialog({ branch, busy, onClose, onRename }: { branch: GitBranch; busy: boolean; onClose: () => void; onRename: (name: string) => void }) {
  const [name, setName] = useState(branch.name);
  return <Dialog title={`Rename ${branch.name}`} onClose={onClose} dirty={name !== branch.name}
    footer={<><Button data-dialog-cancel onClick={onClose}>Cancel</Button><Button variant="primary" busy={busy} busyLabel="Renaming…"
      disabledReason={!name.trim() || name === branch.name ? "Enter a new branch name" : busy ? "Renaming" : null} onClick={() => onRename(name.trim())}>Rename branch</Button></>}>
    <Input label="New branch name" aria-label="New branch name" value={name} onChange={event => setName(event.target.value)}
      onKeyDown={event => { if (event.key === "Enter" && name.trim() && name !== branch.name && !busy) onRename(name.trim()); }} />
  </Dialog>;
}

function DeleteDialog({ branch, unique, busy, onClose, onDelete }: {
  branch: GitBranch; unique: number; busy: boolean; onClose: () => void; onDelete: (branch: GitBranch, force: boolean) => void;
}) {
  return <Dialog title={`Delete ${branch.name}?`} description="Delete unmerged branch" destructive onClose={onClose}
    footer={<><Button data-dialog-cancel onClick={onClose}>Cancel</Button><Button variant="danger-confirm" busy={busy} busyLabel="Deleting…"
      disabledReason={busy ? "Deleting" : null} onClick={() => onDelete(branch, true)}>Delete {branch.name}</Button></>}>
    <p className="m-0 text-v2-base leading-relaxed text-[var(--v2-text-2)]">{branch.name} has {unique} commit{unique === 1 ? "" : "s"} that the current branch does not have. Deleting it can make those commits unreachable.</p>
  </Dialog>;
}

export function BranchDialogs({ dialog, project, scope, statusCount, busy, onDismiss, onCreated, onError, onSwitch, onRename, onDelete }: {
  dialog: BranchDialogState; project: string; scope: GitScopeArg; statusCount: number; busy: boolean; onDismiss: () => void; onCreated: () => void; onError: ErrorHandler;
  onSwitch: (branch: GitBranch, dirty: GitDirtySwitch) => void; onRename: (oldName: string, newName: string) => void; onDelete: (branch: GitBranch, force: boolean) => void;
}) {
  if (!dialog) return null;
  if (dialog.kind === "create") return <CreateBranchDialog project={project} scope={scope} onClose={onDismiss} onCreated={onCreated} onError={onError} />;
  if (dialog.kind === "switch") return <SwitchDialog branch={dialog.branch} count={statusCount} busy={busy} onClose={onDismiss} onSwitch={onSwitch} />;
  if (dialog.kind === "rename") return <RenameDialog branch={dialog.branch} busy={busy} onClose={onDismiss} onRename={next => onRename(dialog.branch.name, next)} />;
  return <DeleteDialog branch={dialog.branch} unique={dialog.unique} busy={busy} onClose={onDismiss} onDelete={onDelete} />;
}
