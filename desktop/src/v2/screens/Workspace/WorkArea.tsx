// The selected seat body; its navigation lives above the seat and document hosts.
import { lazy, Suspense, type RefObject } from "react";
import type { FileHold, HubClient } from "../../../shared/api/client";
import { NotWired } from "../../shell/ClassicLenses";
import { Approval } from "./Approval";
import type { BrowserPreview } from "./browserModel";
import { BrowserTab } from "./BrowserTab";
import type { WorkTab } from "./SeatBar";
import { SeatPane } from "./SeatPane";
import { takesSeatMessage } from "./seatModel";
import { SeatMessage } from "./SeatMessage";
import type { SeatView } from "./seatModel";
import type { DiffState } from "./useSeatDiff";
import { RemoteSeatCode } from "../Code/RemoteSeatCode";

const ChangesTab = lazy(() => import("./ChangesTab"));

export type { WorkTab };
export { SeatPane } from "./SeatPane";

function TabBody({ tab, project, seat, diff, onAddToChat }: { tab: WorkTab; project: string; seat: SeatView; diff: DiffState; onAddToChat?: (text: string) => void }) {
  if (tab === "terminal") {
    return <div className="flex min-h-[360px] min-w-0 flex-1 flex-col bg-[var(--v2-terminal)]"><SeatPane project={project} seat={seat} interactive /></div>;
  }
  if (seat.isHelper) return <NotWired title="Changes" line="Helpers keep their output in the terminal." />;
  if (seat.isOrchestrator) return <NotWired title="Changes" line="The orchestrator works in the project checkout; review it in the Changes column on the left." />;
  // #13938/#14493: a seat on another machine shows its real worktree over ssh, read only —
  // unreachable ssh shows its error here, never an empty "clean" panel.
  if (seat.machine) {
    return <RemoteSeatCode project={project} seat={seat.agent} machine={seat.machine} onAddToChat={onAddToChat} />;
  }
  return <Suspense fallback={<div className="p-4 text-v2-base text-[var(--v2-muted)]">Loading the diff view</div>}><ChangesTab state={diff} seatName={seat.label} onAddToChat={onAddToChat} /></Suspense>;
}

export function WorkArea({ client, project, seat, holds, diff, tab, messageRef, onDecided, onBrowserLoading, browserMax, onBrowserMax, previews = [], messageDraft, showActions = true, onAddToChat }: {
  previews?: BrowserPreview[];
  /** Developer keeps approval and messaging in the bottom Agent panel. */
  showActions?: boolean;
  /** #14619: words the editor's Send to seat put in this seat's message line */
  messageDraft?: { text: string; nonce: number };
  /** #13938: the remote changes view's "Add to chat" hands its hunk to the one chat */
  onAddToChat?: (text: string) => void;
  client: HubClient; project: string; seat: SeatView; holds: FileHold[]; diff: DiffState;
  tab: WorkTab; messageRef: RefObject<HTMLInputElement | null>; onDecided: () => void;
  onBrowserLoading: (loading: boolean) => void; browserMax: boolean; onBrowserMax: (m: boolean) => void;
}) {
  // #14265: a sub-agent is read-only, so its pane has no Terminal and Changes tabs, no approval and no message box.
  if (seat.agentInfo && tab !== "browser") return <div className="flex min-h-0 flex-1 flex-col"><SeatPane project={project} seat={seat} interactive={false} /></div>;
  // #14505: maximized, the browser is the whole column — no seat bar, no approval, no message line.
  const browserOnly = browserMax && tab === "browser";
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Edge to edge under the seat and tool bars: all three share the column's left and right edges, and the column's own radius clips the corners. */}
      <div data-seat-content className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden border-t border-[var(--v2-edge)]">
        {tab === "browser"
          ? <BrowserTab client={client} onLoadingChange={onBrowserLoading} previews={previews} project={project} maximized={browserMax} onMaximize={onBrowserMax} />
          : <TabBody tab={tab} project={project} seat={seat} diff={diff} onAddToChat={onAddToChat} />}
      </div>
      {showActions && !browserOnly && <Approval client={client} holds={holds} seatName={seat.label} onDecided={onDecided} />}
      {/* #14254: the orchestrator is spoken to in the chat panel, so its pane carries no message box. */}
      {showActions && !browserOnly && takesSeatMessage(seat) && <SeatMessage key={seat.key} client={client} project={project} seat={seat} inputRef={messageRef} draft={messageDraft} />}
    </div>
  );
}
