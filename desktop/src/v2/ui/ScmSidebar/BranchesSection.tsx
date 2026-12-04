// The Branches and seats section of the source control sidebar (#14047): the main checkout first,
// then one row per seat from screens/Code/useSeats with its branch, unlanded count and presence.
// Live hub snapshots add remote worktrees and changed-file counts; only a local row changes git scope.
import { Fragment, useId, useState } from "react";
import type { WorktreeFile, WorktreeStatus } from "../../../shared/api/client";
import type { SeatInfo } from "../../screens/Code/model";
import { useScopeGit } from "../../screens/Code/useScopeGit";
import { Avatar } from "../Avatar";
import { seatLabel } from "../identity";
import { ListRow } from "../ListRow";
import { useWorktreeStatuses, worktreeStatusFor, type WorktreeStatusClient } from "./useWorktreeStatuses";

/** The main checkout's branch, from the shared scope read (#14344); null until the read answers. */
function useMainBranch(project: string): string | null {
  const { state } = useScopeGit(project, null);
  return state.kind === "ok" ? state.snap.branch : null;
}

export type BranchesSectionProps = {
  project: string;
  /** the seat whose worktree the sidebar reads, or null for the project checkout */
  scope: string | null;
  seats: SeatInfo[];
  onPickScope: (seat: string | null) => void;
  client?: WorktreeStatusClient;
};

const fileCount = (n: number) => `${n} ${n === 1 ? "file" : "files"}`;

function FileCounts({ file }: { file: WorktreeFile }) {
  return <span className="v2-mono shrink-0 text-v2-small tabular-nums">
    <span className="text-[var(--v2-ok)]">+{file.added ?? "—"}</span>{" "}
    <span className="text-[var(--v2-muted)]">−{file.removed ?? "—"}</span>
  </span>;
}

function RemoteFiles({ id, status }: { id: string; status: WorktreeStatus }) {
  return <div id={id} data-remote-files={status.seat} aria-label={`Changed files for ${status.seat}, read only`} className="flex flex-col pb-1">
    <div className="px-5 py-0.5 text-v2-small text-[var(--v2-faint)]">{status.machine} · read only</div>
    {status.files.map(file => <ListRow key={file.path} indent={20} shell={{ title: `${file.path} · ${file.status}` }}
      name={<span className="v2-mono">{file.path}</span>} trailing={<FileCounts file={file} />}
      end={<span className="v2-mono w-5 whitespace-pre text-center text-v2-small text-[var(--v2-muted)]">{file.status}</span>} />)}
    {status.files.length === 0 && <div className="px-5 py-1 text-v2-body text-[var(--v2-muted)]">No changed files.</div>}
    {status.fileCount > status.files.length && <div className="px-5 py-0.5 text-v2-small text-[var(--v2-faint)]">Showing {status.files.length} of {fileCount(status.fileCount)}</div>}
  </div>;
}

function SeatRow({ seat, status, scope, open, filesId, onPickScope, onToggleRemote }: {
  seat: SeatInfo; status?: WorktreeStatus; scope: string | null; open: boolean; filesId: string;
  onPickScope: (seat: string) => void; onToggleRemote: () => void;
}) {
  const remote = !seat.hasWorktree && !!status;
  const branch = status ? status.branch ?? "detached" : seat.branch ?? "no branch read";
  const ahead = status?.ahead ?? seat.ahead;
  const trailing = [ahead ? `↑${ahead}` : "", status ? fileCount(status.fileCount) : ""].filter(Boolean).join(" · ");
  const title = seat.hasWorktree
    ? `Read ${branch}${ahead ? ` · ${ahead} unlanded` : ""}`
    : status ? `${fileCount(status.fileCount)} on ${status.machine} · read only` : "This session has no worktree to read";
  return <>
    <ListRow selected={seat.hasWorktree && scope === seat.seat} name={seatLabel(seat.seat)}
      meta={<span className="v2-mono">{branch}</span>} leading={<Avatar name={seat.seat} size={16} presence={seat.presence} />}
      trailing={trailing ? <span className="v2-mono shrink-0 text-v2-small text-[var(--v2-muted)]">{trailing}</span> : undefined}
      main={{ "data-scope-row": seat.seat, disabled: !seat.hasWorktree && !status,
        "aria-pressed": seat.hasWorktree && scope === seat.seat, "aria-expanded": remote ? open : undefined,
        "aria-controls": remote ? filesId : undefined,
        onClick: () => { if (seat.hasWorktree) onPickScope(seat.seat); else if (status) onToggleRemote(); }, title }} />
    {remote && open && status && <RemoteFiles id={filesId} status={status} />}
  </>;
}

export function BranchesSection(p: BranchesSectionProps) {
  const mainBranch = useMainBranch(p.project);
  const statuses = useWorktreeStatuses(p.project, p.client);
  const [openRemote, setOpenRemote] = useState<string | null>(null);
  const filesId = useId();
  return (
    <div className="flex flex-col">
      <ListRow selected={p.scope === null} name={<span className="v2-mono">{mainBranch ?? "reading…"}</span>}
        trailing={<span className="shrink-0 text-v2-small text-[var(--v2-faint)]">main checkout</span>}
        main={{ "data-scope-row": "main", "aria-pressed": p.scope === null, onClick: () => p.onPickScope(null),
          title: mainBranch ? `The project checkout on ${mainBranch}` : "The project checkout" }} />
      {p.seats.map(s => <Fragment key={s.seat}>
        <SeatRow seat={s} status={worktreeStatusFor(statuses, s)} scope={p.scope} open={openRemote === s.seat}
          filesId={`${filesId}-${s.seat}`} onPickScope={p.onPickScope}
          onToggleRemote={() => setOpenRemote(open => open === s.seat ? null : s.seat)} />
      </Fragment>)}
      {p.seats.length === 0 && <div className="px-3 py-1 text-v2-body text-[var(--v2-muted)]">No seat sessions for this project.</div>}
    </div>
  );
}
