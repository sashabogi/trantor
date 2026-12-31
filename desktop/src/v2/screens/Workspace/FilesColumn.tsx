import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { Icon as UIIcon } from "../../ui/Icon";
import type { ReviewMessage } from "../../ui/ScmSidebar/reviewScope";
// The source control sidebar on the left of the Workspace (#14044): Changes, Files and Recent
// commits fed by useScopeGit, collapsible to a rail, resizable (#13987 drill). #14047: a Branches
// and seats row click selects that seat in the strip, and the main checkout row selects the orchestrator.
import { Files } from "lucide-react";
import type { HubClient, MachinesHealthReport } from "../../../shared/api/client";
import type { Machine } from "../../../features/machines/api";
import { useMachinesHealth } from "../../../features/fleet/MachineHealth";
import { useMachineList } from "../../../features/machines/MachineName";
import { useRentedMachines, type Place } from "../../../features/fleet/rentedMachines";
import { buildComputerEntries, type RentedMachine } from "../../../features/fleet/machinesViewModel";
import { askForPlaces } from "../../ui/RentPlacesLine";
import { openSettingsAt } from "../../shell/settingsIntent";
import type { SeatInfo } from "../Code/model";
import { useScopeGit } from "../Code/useScopeGit";
import type { Navigate } from "../../routes";
import { ScmSidebar } from "../../ui/ScmSidebar";
import type { ScmView } from "../../ui/ScmSidebar/sectionState";
import type { ReviewReader } from "../../ui/ScmSidebar/usePendingHunks";
import type { DirectAgent } from "../../ui/ScmSidebar/useDirectAgents";
import type { LandClient } from "../../ui/ScmSidebar/landSeat";
import type { GitAiClient } from "../../ui/ScmSidebar/GitAiAction";
import { RAIL } from "../../ui/layoutAllocator";
import {
  requestMachinesPopover,
  setMachinesPlacement,
  useMachinesPlacement,
  useRegisterWorkspaceMachinesPanel,
} from "../../shell/machinesPlacement";
import { SideColumn, type ColumnFrame } from "./SideColumn";
import { WorkspaceMachinesBlock } from "./WorkspaceMachinesBlock";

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
  /** #19203: hub client for the shared useMachinesHealth reading (no second poll). */
  client?: HubClient;
  /** #19203: optional direct health report for isolated tests. */
  machines?: MachinesHealthReport | null;
  machineList?: readonly Machine[];
  rentedMachines?: readonly RentedMachine[];
};

function usePanelHeight(ref: RefObject<HTMLDivElement | null>): number {
  const [height, setHeight] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      const next = Math.round(el.getBoundingClientRect().height || el.clientHeight || 0);
      setHeight(cur => (cur === next ? cur : next));
    };
    measure();
    if (!("ResizeObserver" in globalThis)) return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);
  return height;
}

function MachinesFooterView({ report, machineList, rentedMachines, places, onOpenPlaces, panelOpen, panelHeightPx }: {
  places?: readonly Place[] | null;
  onOpenPlaces?: () => void;
  report: MachinesHealthReport | null;
  machineList?: readonly Machine[];
  rentedMachines?: readonly RentedMachine[];
  panelOpen: boolean;
  panelHeightPx: number;
}) {
  const placement = useMachinesPlacement();
  const rented = rentedMachines ?? [];
  const hasEntries = rented.length > 0 || buildComputerEntries(report, machineList).length > 0;
  const active = panelOpen && placement === "workspace" && hasEntries;
  useRegisterWorkspaceMachinesPanel(active);
  if (!active) return null;
  return (
    <WorkspaceMachinesBlock
      report={report}
      machineList={machineList}
      rented={rented}
      places={places}
      onOpenPlaces={onOpenPlaces}
      panelHeightPx={panelHeightPx}
      onMinimize={() => { setMachinesPlacement("bar"); }}
      onOpenDetails={machine => requestMachinesPopover(machine)}
    />
  );
}

function ClientMachinesFooter({ onOpenPlaces, client, machines, machineList, rentedMachines, panelOpen, panelHeightPx }: {
  client: HubClient;
  onOpenPlaces?: () => void;
  machines?: MachinesHealthReport | null;
  machineList?: readonly Machine[];
  rentedMachines?: readonly RentedMachine[];
  panelOpen: boolean;
  panelHeightPx: number;
}) {
  const live = useMachinesHealth(client);
  const saved = useMachineList();
  const { shown, places } = useRentedMachines(client);
  return (
    <MachinesFooterView
      report={machines !== undefined ? machines : live}
      machineList={machineList ?? saved}
      rentedMachines={rentedMachines ?? shown}
      places={places}
      onOpenPlaces={onOpenPlaces}
      panelOpen={panelOpen}
      panelHeightPx={panelHeightPx}
    />
  );
}

/** The open column: the shared sidebar with this scope's git state (#14512: the top bar's left toggle collapses it). */
function ScmColumn(p: FilesColumnProps) {
  const { state, refresh } = useScopeGit(p.project, p.scope, "changes");
  const columnRef = useRef<HTMLDivElement | null>(null);
  const panelHeightPx = usePanelHeight(columnRef);
  const panelOpen = p.frame.placement !== "rail";
  return (
    <div ref={columnRef} data-files-column-body className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div data-files-list-region className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <ScmSidebar project={p.project} scope={p.scope} scopeName={p.scopeName} state={state} seats={p.seats} onPickScope={p.onPickScope}
          directAgents={p.directAgents}
          onOpenRemoteFile={p.onOpenRemoteFile}
          onMutated={refresh} onOpenFile={p.onOpenFile} onOpenChange={p.onOpenChange} onOpenCommit={p.onOpenCommit} onShownScope={p.onShownScope}
          onReviewMessage={p.onReviewMessage} canAskOrchestrator={p.canAskOrchestrator}
          selectedPath={p.selectedPath} onOpenConflict={p.onOpenConflict} onNavigate={p.onNavigate}
          view={p.view} onView={p.onView} explorerKey={p.explorerKey} reviewReader={p.reviewReader} landClient={p.landClient} aiClient={p.aiClient} />
      </div>
      {p.client ? (
        <ClientMachinesFooter
          client={p.client}
          onOpenPlaces={p.onNavigate && (() => { askForPlaces(); openSettingsAt("machines"); p.onNavigate?.("settings"); })}
          machines={p.machines}
          machineList={p.machineList}
          rentedMachines={p.rentedMachines}
          panelOpen={panelOpen}
          panelHeightPx={panelHeightPx}
        />
      ) : (p.machines !== undefined || (p.rentedMachines?.length ?? 0) > 0) ? (
        <MachinesFooterView
          report={p.machines ?? null}
          machineList={p.machineList}
          rentedMachines={p.rentedMachines}
          panelOpen={panelOpen}
          panelHeightPx={panelHeightPx}
        />
      ) : null}
    </div>
  );
}

export function FilesColumn(p: FilesColumnProps) {
  return (
    <SideColumn frame={p.frame} side="left" railWidth={RAIL.left} labels={LABELS} icon={<UIIcon icon={Files} size={16} aria-hidden />}>
      <ScmColumn {...p} />
    </SideColumn>
  );
}
