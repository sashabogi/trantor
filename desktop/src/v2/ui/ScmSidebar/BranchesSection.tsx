import { refreshGitPolicy } from "../../gitPolicy";
// The Branches and seats section of the source control sidebar (#14047): the main checkout first,
// then one row per seat from screens/Code/useSeats with its branch, unlanded count and presence.
// Live hub snapshots add remote worktrees and changed-file counts; both local and remote rows select their seat.
import { Fragment, useId, useState } from "react";
import type { WorktreeFile, WorktreeStatus } from "../../../shared/api/client";
import type { SeatInfo } from "../../screens/Code/model";
import { useScopeGit } from "../../screens/Code/useScopeGit";
import { Avatar } from "../Avatar";
import { Button } from "../Button";
import { seatLabel } from "../identity";
import { ListRow } from "../ListRow";
import { useWorktreeStatuses, worktreeStatusFor, type WorktreeStatusClient } from "./useWorktreeStatuses";
import { seenOf } from "./GitBar";
import { landSeat, type LandClient } from "./landSeat";
import { DirectAgentRow } from "./DirectAgentRow";
import type { DirectAgent, DirectAgentsLevel } from "./useDirectAgents";

/** The main checkout's read (#14344): its branch names the row, and #14730's Land checks it is still what was seen. */
function useMainCheckout(project: string) {
  const { state } = useScopeGit(project, null);
  return state.kind === "ok" ? state.snap : null;
}

export type BranchesSectionProps = {
  project: string;
  /** the seat whose worktree the sidebar reads, or null for the project checkout */
  scope: string | null;
  seats: SeatInfo[];
  onPickScope: (seat: string | null) => void;
  /** #13938: a remote seat's changed-file row opens its diff vs base, read over ssh */
  onOpenRemoteFile?: (seat: string, machine: string, path: string) => void;
  /** #18107: agents the orchestrator runs outside Trantor, shown as rows under the seats */
  directAgents?: DirectAgent[];
  /** the project's resolved directAgents policy: block, warn or allow (missing means block) */
  directAgentsPolicy?: DirectAgentsLevel;
  client?: WorktreeStatusClient;
  /** #14730 Step 4: Developer mode lands a seat from its row; absent, no Land button shows */
  land?: { client: LandClient; onLanded: () => void };
};

const fileCount = (n: number) => `${n} ${n === 1 ? "file" : "files"}`;

function FileCounts({ file }: { file: WorktreeFile }) {
  return <span className="v2-mono shrink-0 text-v2-small tabular-nums">
    <span className="text-[var(--v2-ok)]">+{file.added ?? "—"}</span>{" "}
    <span className="text-[var(--v2-muted)]">−{file.removed ?? "—"}</span>
  </span>;
}

function RemoteFiles({ id, status, onOpen }: { id: string; status: WorktreeStatus; onOpen?: (path: string) => void }) {
  return <div id={id} data-remote-files={status.seat} aria-label={`Changed files for ${status.seat}, read only`} className="flex flex-col pb-1">
    <div className="px-5 py-0.5 text-v2-small text-[var(--v2-faint)]">{status.machine} · read only</div>
    {status.files.map(file => <ListRow key={file.path} indent={20} shell={{ title: `${file.path} · ${file.status}` }}
      name={<span className="v2-mono">{file.path}</span>} trailing={<FileCounts file={file} />}
      end={<span className="v2-mono w-5 whitespace-pre text-center text-v2-small text-[var(--v2-muted)]">{file.status}</span>}
      main={onOpen ? { "data-remote-file": file.path,
        onClick: () => onOpen(file.path),
        title: `Show ${file.path}'s diff vs base, read from ${status.machine} over SSH` } : undefined} />)}
    {status.files.length === 0 && <div className="px-5 py-1 text-v2-body text-[var(--v2-muted)]">No changed files.</div>}
    {status.fileCount > status.files.length && <div className="px-5 py-0.5 text-v2-small text-[var(--v2-faint)]">Showing {status.files.length} of {fileCount(status.fileCount)}</div>}
  </div>;
}

function SeatRow({ seat, status, scope, open, filesId, onPickScope, onToggleRemote, onOpenRemoteFile, onLand, landing }: {
  seat: SeatInfo; status?: WorktreeStatus; scope: string | null; open: boolean; filesId: string;
  onPickScope: (seat: string) => void; onToggleRemote: () => void;
  /** #13938: a remote file row click opens that file's diff read-only over ssh */
  onOpenRemoteFile?: (seat: string, machine: string, path: string) => void;
  /** present only in Developer mode, for a local seat with work to land */
  onLand?: () => void; landing: boolean;
}) {
  const remote = !seat.hasWorktree;
  const branch = status ? status.branch ?? "detached" : seat.branch ?? "no branch read";
  const ahead = status?.ahead ?? seat.ahead;
  const trailing = [ahead ? `↑${ahead}` : "", status ? fileCount(status.fileCount) : ""].filter(Boolean).join(" · ");
  const title = seat.hasWorktree
    ? `Read ${branch}${ahead ? ` · ${ahead} unlanded` : ""}`
    : status ? `${fileCount(status.fileCount)} on ${status.machine} · read only` : "Read this seat’s Landed history; remote file status is unavailable";
  return <>
    <ListRow selected={scope === seat.seat} name={seatLabel(seat.seat)}
      meta={<span className="v2-mono">{branch}</span>} leading={<Avatar name={seat.seat} size={16} presence={seat.presence} />}
      trailing={trailing ? <span className="v2-mono shrink-0 text-v2-small text-[var(--v2-muted)]">{trailing}</span> : undefined}
      main={{ "data-scope-row": seat.seat,
        "aria-pressed": scope === seat.seat, "aria-expanded": remote ? open : undefined,
        "aria-controls": remote ? filesId : undefined,
        onClick: () => { onPickScope(seat.seat); if (remote) onToggleRemote(); }, title }}
      end={onLand && <Button size="sm" data-land={seat.seat} busy={landing} busyLabel="Landing…" disabledReason={landing ? "Landing this seat" : null} onClick={onLand}
        title={`Merge ${seat.branch ?? `seat/${seat.seat}`} into the checkout, if the project's git policy allows it`}
        className="mr-1.5 !px-1.5 !text-v2-micro">Land</Button>} />
    {remote && open && !status && <div id={filesId} className="px-5 py-1 text-v2-body text-[var(--v2-muted)]">
      Remote file status unavailable. Landed history is read from this machine’s checkout.
    </div>}
    {remote && open && status && <RemoteFiles id={filesId} status={status} onOpen={onOpenRemoteFile ? path => onOpenRemoteFile(status.seat, status.machine, path) : undefined} />}
  </>;
}

export function BranchesSection(p: BranchesSectionProps) {
  const main = useMainCheckout(p.project);
  const mainBranch = main?.branch ?? null;
  const statuses = useWorktreeStatuses(p.project, p.client);
  const [openRemote, setOpenRemote] = useState<string | null>(null);
  const [landing, setLanding] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<{ ok: boolean; text: string } | null>(null);
  const land = p.land;
  const startLand = (seat: SeatInfo) => {
    if (!land || !main) return;
    const branch = seat.branch ?? `seat/${seat.seat}`;
    setLanding(seat.seat);
    setOutcome(null);
    landSeat({ project: p.project, seat: seat.seat, branch, seen: seenOf(main), client: land.client })
      .then(r => {
        if (!r.landed) { refreshGitPolicy(p.project); setOutcome({ ok: false, text: r.reason }); return; }
        if (r.result.status !== "done") refreshGitPolicy(p.project);
        setOutcome({ ok: r.result.status === "done", text: r.result.status === "done" ? `Landed ${branch}` : r.result.reason });
        land.onLanded();
      })
      .catch(e => { refreshGitPolicy(p.project); setOutcome({ ok: false, text: e instanceof Error ? e.message : String(e) }); })
      .finally(() => setLanding(null));
  };
  const filesId = useId();
  return (
    <div className="flex flex-col">
      <ListRow selected={p.scope === null} name={<span className="v2-mono">{mainBranch ?? "reading…"}</span>}
        trailing={<span className="shrink-0 text-v2-small text-[var(--v2-faint)]">main checkout</span>}
        main={{ "data-scope-row": "main", "aria-pressed": p.scope === null, onClick: () => p.onPickScope(null),
          title: mainBranch ? `The project checkout on ${mainBranch}` : "The project checkout" }} />
      {p.seats.map(s => <Fragment key={s.seat}>
        <SeatRow seat={s} status={worktreeStatusFor(statuses, s)} scope={p.scope} open={openRemote === s.seat || p.scope === s.seat}
          filesId={`${filesId}-${s.seat}`} onPickScope={p.onPickScope} landing={landing === s.seat}
          onOpenRemoteFile={p.onOpenRemoteFile}
          onLand={land && main && s.hasWorktree && s.ahead !== 0 ? () => startLand(s) : undefined}
          onToggleRemote={() => setOpenRemote(open => open === s.seat ? null : s.seat)} />
      </Fragment>)}
      {p.directAgents?.map(a => <DirectAgentRow key={a.pid} agent={a} policy={p.directAgentsPolicy ?? "block"} />)}
      {outcome && <div role={outcome.ok ? "status" : "alert"} data-land-outcome
        className={`px-3 py-1 text-v2-body ${outcome.ok ? "text-[var(--v2-text-2)]" : "text-[var(--v2-bad)]"}`}>{outcome.text}</div>}
      {p.seats.length === 0 && !(p.directAgents?.length) && <div className="px-3 py-1 text-v2-body text-[var(--v2-muted)]">No seat sessions for this project.</div>}
    </div>
  );
}
