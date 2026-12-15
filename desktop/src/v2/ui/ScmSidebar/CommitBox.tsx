import { Icon as UIIcon } from "../Icon";
// The commit area of the source control column (#13988, #14344): message, description, amend and undo,
// commit and push. #14619: moved here from the Code screen's changes list, which is gone.
import { useState, type KeyboardEvent } from "react";
import { MoreHorizontal } from "lucide-react";
import { IconButton } from "../IconButton";
import { Button } from "../Button";
import { Input, Textarea } from "../Input";
import { MenuItem } from "../Menu";
import { Kbd } from "../Kbd";
import { SplitButton } from "../SplitButton";
import { Popover } from "../../shell/Popover";
import { checkoutMutationRefusal, historyMutationRefusal, scopeAmend, scopeCommit, scopePush, scopeUndo } from "../../screens/Code/scopeGitApi";
import { useShellMode } from "../../shell/shellMode";
import type { ScopeSnapshot } from "../../screens/Code/useScopeGit";

export function CommitBox({ project, snap, staged, onDone, onError }: {
  project: string; snap: ScopeSnapshot; staged: number; onDone: () => void; onError: (m: string) => void;
}) {
  const [message, setMessage] = useState("");
  const [description, setDescription] = useState("");
  const [amend, setAmend] = useState(false);
  const [busy, setBusy] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const mode = useShellMode();
  const pushRefusal = checkoutMutationRefusal(snap.scope, mode);
  const pushed = !!snap.upstream && snap.ahead === 0;
  const noCommit = snap.log.length === 0;
  const historyReason = historyMutationRefusal(snap.scope, mode) ?? (noCommit ? "There is no commit to change" : pushed ? "The last commit is already pushed" : null);
  const reason = !amend && staged === 0 ? "Nothing is staged yet" : !message.trim() ? "Write a commit message first" : amend && historyReason ? historyReason : busy ? "Working" : null;
  const expanded = staged > 0 || amend;
  const full = description.trim() ? `${message}\n\n${description.trim()}` : message;
  const reset = () => { setMessage(""); setDescription(""); setAmend(false); };
  const commit = (push = false) => {
    setBusy(true);
    void (amend ? scopeAmend(project, snap.scope, full) : scopeCommit(project, snap.scope, full))
      .then(() => push ? scopePush(project, snap.scope) : undefined)
      .then(() => { reset(); onDone(); })
      .catch(e => onError(e instanceof Error ? e.message : String(e)))
      .finally(() => setBusy(false));
  };
  const undo = () => {
    setBusy(true);
    void scopeUndo(project, snap.scope)
      .then(previous => { setMessage(previous); setDescription(""); setAmend(false); onDone(); })
      .catch(e => onError(e instanceof Error ? e.message : String(e)))
      .finally(() => setBusy(false));
  };
  const toggleAmend = () => {
    setAmend(value => !value);
    setMessage(amend ? "" : (snap.log[0]?.subject ?? ""));
    setDescription("");
  };
  // #14344: Cmd+Enter commits from either field.
  const onKey = (e: KeyboardEvent<HTMLElement>) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !reason) commit(); };
  const undoReason = busy ? "Working" : historyReason;
  const amendItem = { label: "Amend last commit", onSelect: toggleAmend, disabledReason: busy ? "Working" : historyReason };
  const undoItem = { label: "Undo last commit", onSelect: undo, disabledReason: undoReason };
  const last = snap.log[0];
  const length = message.length;
  return (
    <div className="flex flex-col gap-2 px-3 py-2">
      <div className="relative flex items-center gap-1">
        <div className="min-w-0 flex-1"><Input id="v2-commit-msg" label="Commit message" value={message} onChange={e => setMessage(e.target.value)} onKeyDown={onKey}
          placeholder="Message for your commit" className={expanded ? "pr-9" : "pr-2.5"} /></div>
        {expanded && length > 0 && <span data-char-count className={`v2-mono pointer-events-none absolute right-2.5 text-v2-small ${length > 72 ? "text-[var(--v2-warn)]" : "text-[var(--v2-muted)]"}`}>{length}</span>}
        {!expanded && (
          <span className="relative shrink-0">
            <IconButton label="More commit actions" title="Amend or undo the last commit" size={28} onClick={() => setMoreOpen(o => !o)}><UIIcon icon={MoreHorizontal} size={14} aria-hidden /></IconButton>
            <Popover open={moreOpen} onClose={() => setMoreOpen(false)} label="More commit actions" align="right">
              {[
                { ...amendItem, busy },
                { ...undoItem, busy },
              ].map(item => <MenuItem key={item.label} disabledReason={item.disabledReason} busy={item.busy} onSelect={item.onSelect}>{item.label}</MenuItem>)}
            </Popover>
          </span>
        )}
      </div>
      {expanded && (
        <>
          <Textarea id="v2-commit-desc" label="Commit description" optional value={description} onChange={e => setDescription(e.target.value)} onKeyDown={onKey} rows={2}
            placeholder="Description (optional)" className="resize-none" />
          {amend && (
            <div className="flex items-center gap-2 text-v2-small text-[var(--v2-muted)]">
              <span className="flex-1">Amending the last commit</span>
              <Button variant="quiet" size="sm" onClick={toggleAmend}>Cancel</Button>
            </div>
          )}
          <SplitButton label={amend ? "Amend commit" : `Commit ${staged} ${staged === 1 ? "file" : "files"}`} onPrimary={() => commit()} disabledReason={reason}
            menuLabel="More commit actions" hint={<Kbd onAccent>⌘↵</Kbd>}
            items={[{ label: "Commit and push", onSelect: () => commit(true), disabledReason: reason ?? pushRefusal }, amendItem, undoItem]} />
        </>
      )}
      {snap.status.length === 0 && !amend && (
        <div className="flex flex-col text-v2-small">
          <span className="text-[var(--v2-text-2)]">Nothing to commit</span>
          {last && <span className="truncate text-[var(--v2-faint)]" title={last.subject}>{last.subject} · {last.when}</span>}
        </div>
      )}
    </div>
  );
}
