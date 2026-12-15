import { Icon as UIIcon } from "../Icon";
// The Landed group at the top of Changes (#14697): commits since the operator last looked —
// merges included, first-parent files; a file opens its diff, the hover action opens the commit.
// #14721: one landing is one calm row (sha, subject, file count, summed +/-) that expands on
// click, capped at the newest five behind an "N more" row so Changes and the seats stay in view.
import { useState } from "react";
import { History } from "lucide-react";
import type { GitLandedCommit, GitLandedFile, GitLogEntry } from "../../../features/code/gitApi";
import { showLetter } from "../../screens/Code/CommitDetail";
import { Counts, StatusLetter } from "../../screens/Code/parts";
import { IconButton } from "../IconButton";
import { ListRow } from "../ListRow";
import { CollapsibleSection } from "./CollapsibleSection";
import { useNewCommits } from "./CommitsSection";
import { EmptyState } from "../EmptyState";
import type { ScopeSnapshot } from "../../screens/Code/useScopeGit";

/** #14721: rows the group adds before the operator reads it. */
const SHOWN = 5;

export type LandedSectionProps = {
  commits: GitLandedCommit[];
  /** more commits landed than the read lists */
  truncated: boolean;
  /** the scope's log, so a commit that just arrived glows like Recent commits does (#14300) */
  log: GitLogEntry[];
  onOpenCommit: (sha: string, path?: string) => void;
  /** the operator has caught up: the group clears and new commits start a fresh one */
  onSeen: () => void;
};

const sum = (files: GitLandedFile[], key: "plus" | "minus"): number => files.reduce((n, f) => n + (f[key] ?? 0), 0);

function LandedCommit({ commit, fresh, onOpenCommit }: { commit: GitLandedCommit; fresh: boolean; onOpenCommit: (sha: string, path?: string) => void }) {
  const [open, setOpen] = useState(false);
  const files = commit.files.length;
  const plural = files === 1 ? "file" : "files";
  return (
    <div data-landed={commit.sha} data-expanded={open || undefined} className="@container">
      <ListRow name={commit.subject} mainClassName={fresh ? "v2-commit-new" : ""}
        leading={<span className="v2-mono shrink-0 text-v2-small text-[var(--v2-faint)]">{commit.sha.slice(0, 7)}</span>}
        trailing={<span data-landed-stats className="flex shrink-0 items-center gap-1.5 whitespace-nowrap text-v2-small text-[var(--v2-faint)]">
          {commit.merge && <span data-merge title="A merge: expanding lists what it landed, not the merged branch's history"
            className="rounded-sm border border-[var(--v2-edge-2)] px-1 text-v2-micro text-[var(--v2-muted)]">merge</span>}
          {/* #14803: in a column too narrow for sha + stats the word goes before anything clips */}
          <span data-landed-count>{files}<span data-landed-word className="@max-[13rem]:hidden"> {plural}</span></span>
          <Counts plus={sum(commit.files, "plus")} minus={sum(commit.files, "minus")} />
        </span>}
        actions={<IconButton data-open-commit label={`Open ${commit.subject} in History`} title={`Open ${commit.subject} in History`}
          size={20} onClick={() => onOpenCommit(commit.sha)}>
          <UIIcon icon={History} size={12} aria-hidden />
        </IconButton>}
        main={{ "data-sha": commit.sha, "data-new": fresh || undefined, onClick: () => setOpen(o => !o),
          title: `${open ? "Collapse" : "Expand"} ${commit.subject} · ${files} ${plural} · ${commit.when}` }} />
      {open && commit.files.map(f => {
        const cut = f.path.lastIndexOf("/");
        return (
          <ListRow key={f.path} depth={1}
            name={cut < 0 ? f.path : f.path.slice(cut + 1)} meta={cut > 0 ? f.path.slice(0, cut) : undefined}
            trailing={<Counts plus={f.plus} minus={f.minus} />}
            end={<StatusLetter letter={showLetter(f.status)} />}
            main={{ "data-landed-file": f.path, onClick: () => onOpenCommit(commit.sha, f.path), title: `Open the diff for ${f.path}` }} />
        );
      })}
    </div>
  );
}

export function LandedSection({ commits, truncated, log, onOpenCommit, onSeen }: LandedSectionProps) {
  const fresh = useNewCommits(log);
  const [all, setAll] = useState(false);
  const shown = all || commits.length <= SHOWN ? commits : commits.slice(0, SHOWN);
  const hidden = commits.length - shown.length;
  return (
    <CollapsibleSection section="landed" title="Landed" count={commits.length}
      actions={[{ label: "Mark seen", title: "Clear the Landed list; commits that arrive next show again", onClick: onSeen }]}>
      {shown.map(c => <LandedCommit key={c.sha} commit={c} fresh={fresh.has(c.sha)} onOpenCommit={onOpenCommit} />)}
      {hidden > 0 && (
        <button type="button" data-landed-rest onClick={() => setAll(true)}
          title={`Show the ${hidden} older ${hidden === 1 ? "commit" : "commits"} that landed since you last looked`}
          className="flex h-6 w-full items-center border-0 bg-transparent px-3 text-left text-v2-small text-[var(--v2-muted)]">
          {hidden} more
        </button>
      )}
      {truncated && <div data-landed-more className="px-3 pb-1 text-v2-small text-[var(--v2-muted)]">and older commits since you last looked</div>}
    </CollapsibleSection>
  );
}

/** #15773: a seat's Landed lists only its Trantor-Seat commits; a seat with no files, no unlanded
 * commits and nothing of its own landed says so rather than borrowing main's history. */
export function seatIsIdle(seatScope: boolean, snap: Pick<ScopeSnapshot, "status" | "ahead" | "landed">): boolean {
  return seatScope && snap.status.length === 0 && !snap.ahead && (snap.landed?.length ?? 0) === 0;
}

export function SeatIdle({ name }: { name: string }) {
  return (
    <div data-seat-idle>
      <EmptyState inline icon={<UIIcon icon={History} size={20} />} title={`${name} has nothing in progress`}
        description="No changed files, no unlanded commits, and none of its commits landed since you last looked." />
    </div>
  );
}
