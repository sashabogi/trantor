// The Landed group at the top of Changes (#14697): commits that reached this checkout since the
// operator last looked — merges included, each commit's files from its first-parent diff, so
// merged work shows the poll it arrives instead of nothing at all. A file opens its diff; the
// commit row opens the commit; Mark seen clears the group until the next landing.
import type { GitLandedCommit, GitLogEntry } from "../../../features/code/gitApi";
import { showLetter } from "../../screens/Code/CommitDetail";
import { Counts, StatusLetter } from "../../screens/Code/parts";
import { ListRow } from "../ListRow";
import { CollapsibleSection } from "./CollapsibleSection";
import { useNewCommits } from "./CommitsSection";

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

function LandedCommitRows({ commit, fresh, onOpenCommit }: { commit: GitLandedCommit; fresh: boolean; onOpenCommit: (sha: string, path?: string) => void }) {
  return (
    <div data-landed={commit.sha}>
      <ListRow name={commit.subject} mainClassName={fresh ? "v2-commit-new" : ""}
        leading={<span className="v2-mono shrink-0 text-v2-small text-[var(--v2-faint)]">{commit.sha.slice(0, 7)}</span>}
        trailing={<span className="flex shrink-0 items-center gap-1.5 text-v2-small text-[var(--v2-faint)]">
          {commit.merge && <span data-merge title="A merge: the files below are what it landed"
            className="rounded-sm border border-[var(--v2-edge-2)] px-1 text-v2-micro text-[var(--v2-muted)]">merge</span>}
          {commit.when}
        </span>}
        main={{ "data-sha": commit.sha, "data-new": fresh || undefined, onClick: () => onOpenCommit(commit.sha), title: `Open ${commit.subject} in History` }} />
      {commit.files.map(f => {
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
  return (
    <CollapsibleSection section="landed" title="Landed" count={commits.length}
      actions={[{ label: "Mark seen", title: "Clear the Landed list; commits that arrive next show again", onClick: onSeen }]}>
      {commits.map(c => <LandedCommitRows key={c.sha} commit={c} fresh={fresh.has(c.sha)} onOpenCommit={onOpenCommit} />)}
      {truncated && <div data-landed-more className="px-3 pb-1 text-v2-small text-[var(--v2-muted)]">and older commits since you last looked</div>}
    </CollapsibleSection>
  );
}
