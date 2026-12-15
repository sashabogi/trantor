import { GitCompare } from "lucide-react";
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
import { RightReview, type RightReviewProps } from "./RightPanel";
import type { ReviewTarget } from "./chatColumnState";
import { ReviewTabs } from "./ReviewTabs";
import type { ReviewTab } from "./reviewTabsModel";

const ChangesTab = lazy(() => import("./ChangesTab"));
const LABELS = { rail: "Changes rail", column: "Changes column", drawer: "Changes drawer", resize: "Resize changes", expand: "Open changes", expandTitle: "Open changes" };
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

export function ChangesColumn({ frame, target, review, reviewTabs, ...props }: ReviewProps & {
  frame: ColumnFrame; seat?: SeatView; diff: DiffState;
  target?: ReviewTarget | null; review?: Omit<RightReviewProps, "target">;
  reviewTabs?: { tabs: ReviewTab[]; activeId: string | null; onActivate: (id: string) => void; onPin: (id: string) => void;
    onClose: (id: string) => void; onCloseOthers: (id: string) => void; onCloseAll: () => void };
}) {
  const { seat } = props;
  const title = target?.kind === "diff" ? `${target.path} · ${target.scope ?? "Project checkout"}`
    : target?.kind === "commit" ? `Commit ${target.sha.slice(0, 7)} · ${target.scope ?? "Project checkout"}`
      : `Changes · ${seat && !seat.isOrchestrator ? seat.label : "Project checkout"}`;
  return (
    <SideColumn frame={frame} side="right" railWidth={RAIL.chat} labels={LABELS} icon={<UIIcon icon={GitCompare} size={16} aria-hidden />}>
      <h2 className={target && reviewTabs ? "sr-only" : "m-0 truncate border-b border-[var(--v2-edge)] px-3 py-2 text-v2-base font-semibold"}>{title}</h2>
      {target && reviewTabs && <ReviewTabs {...reviewTabs} />}
      <Suspense fallback={<Notice>Loading changes</Notice>}>
        {target && review ? <RightReview key={JSON.stringify(target)} {...review} target={target} /> : <Review key={seat?.key} {...props} />}
      </Suspense>
    </SideColumn>
  );
}
