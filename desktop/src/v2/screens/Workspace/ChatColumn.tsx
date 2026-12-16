import { Globe, MessagesSquare } from "lucide-react";
import { lazy, Suspense, useState, type ReactNode } from "react";
import { Icon as UIIcon } from "../../ui/Icon";
import { Select } from "../../ui/Select";
import { RAIL } from "../../ui/layoutAllocator";
import { RemoteSeatCode } from "../Code/RemoteSeatCode";
import { useScopeGit } from "../Code/useScopeGit";
import { DiffPane } from "../Code/DiffPane";
import { statusSignature } from "../Code/SourceDocuments";
import { useFileDiff } from "../Code/usePatch";
import { SideColumn, type ColumnFrame } from "./SideColumn";
import type { SeatView } from "./seatModel";
import type { DiffState } from "./useSeatDiff";

const ChangesTab = lazy(() => import("./ChangesTab"));
const LABELS = { rail: "Session rail", column: "Session column", drawer: "Session drawer", resize: "Resize session", expand: "Open session", expandTitle: "Open session" };
type ReviewProps = { project: string; onAddToChat: (text: string) => void };

function Notice({ children }: { children: ReactNode }) {
  return <div className="p-4 text-v2-base text-[var(--v2-muted)]">{children}</div>;
}

// seat_diff only accepts crew worktrees. Read the main checkout through the shared SCM snapshot.
function CheckoutChanges({ project, onAddToChat }: ReviewProps) {
  const { state } = useScopeGit(project, null);
  const [picked, setPicked] = useState<string>();
  const snap = state.kind === "ok" ? state.snap : null;
  const paths = snap?.status.map(entry => entry.path) ?? [];
  const path = picked && paths.includes(picked) ? picked : paths[0];
  const patch = useFileDiff(project, null, path ?? null, snap ? statusSignature(snap) : "");
  if (!snap) return <Notice>{state.kind === "error" ? state.reason : "Reading checkout changes"}</Notice>;
  if (!path) return <Notice>No uncommitted changes in the project checkout.</Notice>;
  return <>
    <Select aria-label="Changed file" className="mx-2 my-1 min-w-0"
      value={path} onChange={e => setPicked(e.target.value)}>
      {paths.map(file => <option key={file} value={file}>{file}</option>)}
    </Select>
    <DiffPane strip={false} chips={[]} selected={path} onSelect={setPicked} patch={patch} onAddToChat={onAddToChat}
      project={project} scope={null} empty="Git shows no text diff for this file." />
  </>;
}

function Review({ seat, diff, ...props }: ReviewProps & { seat?: SeatView; diff: DiffState }) {
  if (!seat || seat.isOrchestrator) return <CheckoutChanges {...props} />;
  if (seat.isHelper || seat.agentInfo) return <Notice>This session has no separate worktree.</Notice>;
  if (seat.machine) return <RemoteSeatCode {...props} seat={seat.agent} machine={seat.machine} />;
  return <ChangesTab state={diff} seatName={seat.label} onAddToChat={props.onAddToChat} />;
}

export function ChangesOverview({ seat, ...props }: ReviewProps & { seat?: SeatView; diff: DiffState }) {
  return <>
    <h2 className="m-0 truncate border-b border-[var(--v2-edge)] px-3 py-2 text-v2-base font-semibold">
      Changes · {seat && !seat.isOrchestrator ? seat.label : "Project checkout"}
    </h2>
    <Suspense fallback={<Notice>Loading changes</Notice>}>
      <Review key={seat?.key} seat={seat} {...props} />
    </Suspense>
  </>;
}

export function SessionColumn({ frame, working, children }: { frame: ColumnFrame; working: boolean; children: ReactNode }) {
  return <SideColumn frame={frame} side="right" working={working} railWidth={RAIL.chat} labels={LABELS}
    icon={<UIIcon icon={MessagesSquare} size={16} aria-hidden />}>
    <div data-slot="seat" className="flex min-h-0 min-w-0 flex-1 flex-col">{children}</div>
  </SideColumn>;
}


const PREVIEW_LABELS = { rail: "Preview rail", column: "Preview column", drawer: "Preview drawer", resize: "Resize preview", expand: "Open preview", expandTitle: "Open browser and previews" };

export function PreviewColumn({ frame, children }: { frame: ColumnFrame; children: ReactNode }) {
  return <SideColumn hideRail frame={frame} side="right" railWidth={RAIL.chat} labels={PREVIEW_LABELS}
    icon={<UIIcon icon={Globe} size={16} aria-hidden />}>
    {children}
  </SideColumn>;
}
