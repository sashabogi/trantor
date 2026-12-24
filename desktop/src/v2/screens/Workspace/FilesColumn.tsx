import { Icon as UIIcon } from "../../ui/Icon";
import type { ReviewMessage } from "../../ui/ScmSidebar/reviewScope";
// The source control sidebar on the left of the Workspace (#14044): Changes, Files and Recent
// commits fed by useScopeGit, collapsible to a rail, resizable (#13987 drill). #14047: a Branches
// and seats row click selects that seat in the strip, and the main checkout row selects the orchestrator.
import { Files } from "lucide-react";
import type { SeatInfo } from "../Code/model";
import { useScopeGit } from "../Code/useScopeGit";
import type { Navigate } from "../../routes";
import { ScmSidebar } from "../../ui/ScmSidebar";
import type { ScmView } from "../../ui/ScmSidebar/sectionState";
import type { ReviewReader } from "../../ui/ScmSidebar/usePendingHunks";
import type { DirectAgent, DirectAgentsLevel } from "../../ui/ScmSidebar/useDirectAgents";
import type { LandClient } from "../../ui/ScmSidebar/landSeat";
import type { GitAiClient } from "../../ui/ScmSidebar/GitAiAction";
import { RAIL } from "../../ui/layoutAllocator";
import { SideColumn, type ColumnFrame } from "./SideColumn";

const LABELS = {
  rail: "Files rail", column: "Source control", drawer: "Source control drawer", resize: "Resize files",
  expand: "Open files", expandTitle: "Open the source control sidebar",
};

export type FilesColumnProps = {
  onReviewMessage?: (message: ReviewMessage) => void;
  canAskOrchestrator?: boolean;
  /** #14618: docked, rail or drawer, with the width the layout allocator gave it. */
  frame: ColumnFrame; project: string;
  /** the seat whose worktree to show, or null for the project checkout. */
  scope: string | null; scopeName: string;
  /** the project's seats, as screens/Code/useSeats reads them */
  seats: SeatInfo[];
  /** #18107: agents the orchestrator runs outside Trantor, shown under Branches and seats */
  directAgents?: DirectAgent[];
  /** the project's resolved directAgents policy: block, warn or allow (missing means block) */
  directAgentsPolicy?: DirectAgentsLevel;
  /** a Branches and seats row click: null is the main checkout, which selects the orchestrator */
  onPickScope: (seat: string | null) => void;
  /** #13938: a remote seat's changed-file row opens its diff vs base, read over ssh */
  onOpenRemoteFile?: (seat: string, machine: string, path: string) => void;
  onOpenFile: (path: string, line?: number, column?: number) => void;
  onOpenChange: (path: string) => void;
  /** #14697: a landed file's diff opens its commit focused on that file */
  onOpenCommit: (sha: string, path?: string) => void;
  /** #14265: the scope the sidebar is showing, a wt: scope while an agent worktree is picked */
  onShownScope?: (scope: string | null) => void;
  /** #14344: the file the host last opened, so its row shows as selected like in Code */
  selectedPath?: string | null;
  /** #14344: a conflicted row's Resolve; the host opens the merge flow */
  onOpenConflict?: (path: string) => void;
  onNavigate?: Navigate;
  /** #14619: the host drives Changes / Files / Search, and bumps the tree after a folder reveal */
  view?: ScmView; onView?: (view: ScmView) => void; explorerKey?: number;
  /** #14730: Mixed mode's sidebar reads each seat's pending hunks from the hub */
  reviewReader?: ReviewReader;
  landClient?: LandClient;
  aiClient?: GitAiClient;
};

/** The open column: the shared sidebar with this scope's git state (#14512: the top bar's left toggle collapses it). */
function ScmColumn(p: FilesColumnProps) {
  const { state, refresh } = useScopeGit(p.project, p.scope, "changes");
  return (
    <ScmSidebar project={p.project} scope={p.scope} scopeName={p.scopeName} state={state} seats={p.seats} onPickScope={p.onPickScope}
      directAgents={p.directAgents} directAgentsPolicy={p.directAgentsPolicy}
      onOpenRemoteFile={p.onOpenRemoteFile}
      onMutated={refresh} onOpenFile={p.onOpenFile} onOpenChange={p.onOpenChange} onOpenCommit={p.onOpenCommit} onShownScope={p.onShownScope}
      onReviewMessage={p.onReviewMessage} canAskOrchestrator={p.canAskOrchestrator}
      selectedPath={p.selectedPath} onOpenConflict={p.onOpenConflict} onNavigate={p.onNavigate}
      view={p.view} onView={p.onView} explorerKey={p.explorerKey} reviewReader={p.reviewReader} landClient={p.landClient} aiClient={p.aiClient} />
  );
}

export function FilesColumn(p: FilesColumnProps) {
  return (
    <SideColumn frame={p.frame} side="left" railWidth={RAIL.left} labels={LABELS} icon={<UIIcon icon={Files} size={16} aria-hidden />}>
      <ScmColumn {...p} />
    </SideColumn>
  );
}
