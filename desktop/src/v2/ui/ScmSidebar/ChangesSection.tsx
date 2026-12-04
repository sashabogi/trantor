// The Changes view of the source control sidebar (#14044): the commit area, then the Staged and Changes
// groups, each row its name, folder, counts and letter with stage/unstage and discard in a column that only
// shows on hover. Every mutation reuses the Code screen's scoped git bridge; discard confirms and copies
// to the Trash before restoring or removing anything. #14344: groups instead of one flat list.
import { useState } from "react";
import { Archive, ChevronDown, ChevronRight, Minus, MoreHorizontal, Plus, Undo2 } from "lucide-react";
import { isUnmerged, lineCountFor, stageableChanges, type GitStatusEntry } from "../../../features/code/gitApi";
import { IconButton } from "../IconButton";
import { ListRow } from "../ListRow";
import { Popover } from "../../shell/Popover";
import { CommitBox } from "./CommitBox";
import { fileChipLabel, type Letter } from "../../screens/Code/model";
import { Counts, StatusLetter } from "../../screens/Code/parts";
import { checkoutMutationRefusal, scopeStage, scopeStashSave } from "../../screens/Code/scopeGitApi";
import { HunkList } from "./HunkList";
import { statusSignature } from "../../screens/Code/SourceDocuments";
import { DiscardConfirmation, useDiscard } from "../../screens/Code/DiscardControls";
import { useShellMode } from "../../shell/shellMode";
import type { ScopeSnapshot } from "../../screens/Code/useScopeGit";
import { CollapsibleSection } from "./CollapsibleSection";

const CONFLICT_REASON = "Staging would erase git's conflict record. Resolve it first.";

export type FlatChange = {
  path: string;
  letter: Letter | "U";
  conflict: boolean;
  /** something sits in the index for this path (conflicts are never staged) */
  staged: boolean;
  /** worktree changes remain beyond the index, or the file is untracked */
  unstaged: boolean;
};

/** One row per changed path, with the letter the diff chips use and the row action's direction. */
export function flatChanges(status: GitStatusEntry[]): FlatChange[] {
  return status.map(e => ({
    path: e.path,
    letter: e.x === "?" ? "U" : fileChipLabel(e.y.trim() ? e.y : e.x),
    conflict: isUnmerged(e),
    staged: e.x !== " " && e.x !== "?" && !isUnmerged(e),
    unstaged: e.x === "?" || e.y.trim() !== "",
  }));
}

export type ChangeGroups = { staged: FlatChange[]; changes: FlatChange[] };

/** The Staged group (letters from the index side) and the Changes group (worktree side and untracked); a path edited after staging is in both. */
export function groupChanges(status: GitStatusEntry[]): ChangeGroups {
  const rows = flatChanges(status);
  return {
    staged: rows.filter(r => r.staged).map(r => {
      const entry = status.find(e => e.path === r.path);
      return { ...r, letter: fileChipLabel(entry?.x ?? "M") };
    }),
    changes: rows.filter(r => r.unstaged),
  };
}

type RowProps = {
  change: FlatChange; snap: ScopeSnapshot; selected: boolean; unstage: boolean;
  onOpen: (path: string) => void; onStage: (path: string, unstage: boolean) => void; onConflict: (path: string) => void;
  onDiscard: (path: string) => void; discardReason: string | null;
  /** #14730: Orchestrator and Mixed list changes without stage or discard */
  readOnly: boolean;
  /** #14730 Step 3: the row's hunks are showing below it */
  expanded: boolean; onToggleHunks: (path: string) => void;
  /** #14730 Step 3: discard-to-stash, so the change can come back */
  onStash: (path: string) => void;
};

function ChangeRow({ change, snap, selected, unstage, onOpen, onStage, onConflict, onDiscard, discardReason, readOnly, expanded, onToggleHunks, onStash }: RowProps) {
  const n = lineCountFor(snap.counts, change.path);
  const verb = unstage ? "Unstage" : "Stage";
  const cut = change.path.lastIndexOf("/");
  // #14633: an untracked row's stage action is a labeled, always-visible chip — a hover-only + is
  // not findable, and a person new to the app has no way to learn what staging is.
  const untracked = !readOnly && !unstage && change.letter === "U";
  const hunks = !readOnly && !change.conflict && change.letter !== "U";
  // #14268: Enter opens the diff, Space stages or unstages, Delete discards, like an IDE's changes list.
  const keys = (e: { key: string; preventDefault: () => void }) => {
    if (readOnly) return;
    if (e.key === " " && !change.conflict) { e.preventDefault(); onStage(change.path, unstage); }
    if (e.key === "Delete" && !discardReason) { e.preventDefault(); onDiscard(change.path); }
  };
  return (
    <ListRow selected={selected} shell={{ "data-change": change.path }}
      main={{ onClick: () => onOpen(change.path), title: `Show the diff for ${change.path}`, onKeyDown: keys }}
      name={cut < 0 ? change.path : change.path.slice(cut + 1)} meta={cut > 0 ? change.path.slice(0, cut) : undefined}
      trailing={n ? <Counts plus={n.plus} minus={n.minus} /> : undefined}
      actions={readOnly ? undefined : <>
        {hunks && (
          <IconButton label={`${expanded ? "Hide" : "Show"} hunks for ${change.path}`} title={expanded ? "Hide hunks" : "Stage or unstage by hunk"} size={20}
            onClick={() => onToggleHunks(change.path)}>
            {expanded ? <ChevronDown size={12} aria-hidden /> : <ChevronRight size={12} aria-hidden />}
          </IconButton>
        )}
        {!unstage && (
          <IconButton label={`Stash ${change.path}`} title={discardReason ?? "Move this change to a stash, to bring back later"} size={20}
            disabled={!!discardReason} onClick={() => onStash(change.path)}>
            <Archive size={12} aria-hidden />
          </IconButton>
        )}
        <IconButton label={`Discard ${change.path}`} title={discardReason ?? "Copy to Trash, then discard"} size={20} disabled={!!discardReason}
          onClick={() => onDiscard(change.path)}>
          <Undo2 size={12} aria-hidden />
        </IconButton>
        {!untracked && (
          <IconButton label={`${verb} ${change.path}`} title={change.conflict ? CONFLICT_REASON : verb} size={20}
            disabled={change.conflict} onClick={() => onStage(change.path, unstage)}>
            {unstage ? <Minus size={12} aria-hidden /> : <Plus size={12} aria-hidden />}
          </IconButton>
        )}
      </>}
      end={<>
        {untracked && (
          <button type="button" data-stage onClick={() => onStage(change.path, false)} title="Stage this new file"
            disabled={change.conflict}
            className="mr-1.5 rounded-sm border-0 bg-[var(--v2-accent-soft)] px-1.5 text-v2-micro text-[var(--v2-accent)] disabled:opacity-45">Stage</button>
        )}
        {change.conflict && (
          <button type="button" onClick={() => onConflict(change.path)} title="Resolve this conflict"
            className="mr-1.5 rounded-sm border-0 bg-[var(--v2-bad-soft)] px-1.5 text-v2-micro text-[var(--v2-bad)]">conflict</button>
        )}
        <StatusLetter letter={change.letter} />
      </>} />
  );
}

export type ChangesSectionProps = {
  project: string;
  snap: ScopeSnapshot;
  /** the change whose diff the host is showing, if any */
  selected: string | null;
  onOpen: (path: string) => void;
  onMutated: () => void;
  onOpenConflict?: (path: string) => void;
  /** #14730: the mode offers no staging; the rows still open their diffs */
  readOnly?: boolean;
};

export function ChangesSection({ project, snap, selected, onOpen, onMutated, onOpenConflict, readOnly = false }: ChangesSectionProps) {
  const [error, setError] = useState<string | null>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const mode = useShellMode();
  const discard = useDiscard(project, snap.scope, onMutated);
  const refusal = checkoutMutationRefusal(snap.scope, mode);
  const groups = groupChanges(snap.status);
  const staged = groups.staged.length;
  const stageAll = stageableChanges(snap.status);
  const allReason = refusal ?? (snap.status.some(isUnmerged) ? "Resolve conflicts before discarding all changes" : null);
  const confirmation = (path: string | null) => discard.target?.path === path
    ? <DiscardConfirmation target={discard.target} busy={discard.busy} onConfirm={discard.confirm} onCancel={() => discard.setTarget(null)} /> : null;
  const stage = (paths: string[], unstage: boolean) => {
    if (paths.length === 0) return;
    scopeStage(project, snap.scope, paths, unstage)
      .then(() => { setError(null); onMutated(); })
      .catch(e => setError(e instanceof Error ? e.message : String(e)));
  };
  const stash = (path: string) => {
    scopeStashSave(project, snap.scope, `Stashed ${path}`, [path])
      .then(() => { setError(null); onMutated(); })
      .catch(e => setError(e instanceof Error ? e.message : String(e)));
  };
  const toggle = (key: string) => setOpen(prev => {
    const next = new Set(prev);
    if (!next.delete(key)) next.add(key);
    return next;
  });
  const sig = statusSignature(snap);
  const rowsOf = (list: FlatChange[], unstage: boolean) => list.map(r => {
    const key = `${unstage ? "s" : "u"}-${r.path}`;
    const expanded = !readOnly && open.has(key);
    return (
      <div key={key}>
        <ChangeRow change={r} snap={snap} selected={selected === r.path} unstage={unstage}
          onOpen={onOpen} onStage={(path, un) => stage([path], un)} onConflict={p => onOpenConflict?.(p)}
          onDiscard={path => discard.setTarget({ path })} discardReason={refusal ?? (r.conflict ? "Resolve this conflict before discarding" : null)} readOnly={readOnly}
          expanded={expanded} onToggleHunks={() => toggle(key)} onStash={stash} />
        {expanded && <HunkList project={project} scope={snap.scope} path={r.path} side={unstage ? "staged" : "unstaged"} revision={sig} onMutated={onMutated} />}
        {confirmation(r.path)}
      </div>
    );
  });
  const discardMenu = (
    <span className="relative">
      <IconButton label="More actions for Changes" title="More actions" size={20} onClick={() => setMoreOpen(o => !o)}>
        <MoreHorizontal size={12} aria-hidden />
      </IconButton>
      <Popover open={moreOpen} onClose={() => setMoreOpen(false)} label="More actions for Changes" align="right">
        <button type="button" role="menuitem" disabled={!!allReason} title={allReason ?? "Copy every change to Trash, then discard all"}
          onClick={() => { setMoreOpen(false); discard.setTarget({ path: null }); }}
          className="v2-hover flex w-full items-center rounded-md border-0 bg-transparent px-2 py-1.5 text-left text-v2-base text-[var(--v2-text-2)] disabled:opacity-45">Discard all</button>
      </Popover>
    </span>
  );
  return (
    <div className="flex flex-col">
      {!readOnly && <CommitBox project={project} snap={snap} staged={staged} onDone={onMutated} onError={setError} />}
      {(error ?? discard.error) && <div role="alert" className="px-3 py-1.5 text-v2-body text-[var(--v2-bad)]">{error ?? discard.error}</div>}
      {staged > 0 && (
        <CollapsibleSection section="staged" title="Staged" count={staged}
          actions={readOnly ? undefined : [{ label: "Unstage all", title: "Unstage every staged file", onClick: () => stage(groups.staged.map(r => r.path), true) }]}>
          {rowsOf(groups.staged, true)}
        </CollapsibleSection>
      )}
      {groups.changes.length > 0 && (
        <CollapsibleSection section="changes" title="Changes" count={groups.changes.length} menu={readOnly ? undefined : discardMenu}
          actions={readOnly ? undefined : [{ label: "Stage all", title: "Stage every non-conflicted change in one batch",
            disabledReason: stageAll.length === 0 ? "Nothing left to stage (conflicted files stay out)" : null, onClick: () => stage(stageAll, false) }]}>
          {confirmation(null)}
          {rowsOf(groups.changes, false)}
        </CollapsibleSection>
      )}
    </div>
  );
}
