// The selected seat body; its navigation lives above the seat and document hosts.
import { lazy, Suspense, type RefObject } from "react";
import type { FileHold, HubClient } from "../../../shared/api/client";
import { PaneBoundary } from "../../../features/workspace/PaneBoundary";
import { NotWired } from "../../shell/ClassicLenses";
import { Approval } from "./Approval";
import type { BrowserPreview } from "./browserModel";
import { BrowserTab } from "./BrowserTab";
import type { WorkTab } from "./SeatBar";
import { usePanes } from "./panes";
import { takesSeatMessage } from "./seatModel";
import { SeatMessage } from "./SeatMessage";
import { SubagentPane } from "./SubagentPane";
import type { SeatView } from "./seatModel";
import type { DiffState } from "./useSeatDiff";

const ChangesTab = lazy(() => import("./ChangesTab"));

export type { WorkTab };

/** The live terminal for one seat; shared by Focus, Split and Grid so they never drift (#13987). */
function SeatTerminal({ project, seat, interactive }: { project: string; seat: SeatView; interactive: boolean }) {
  const { TerminalPane: Terminal } = usePanes();
  return (
    <PaneBoundary key={seat.key}>
      <Terminal project={project} agent={seat.agent} peer={seat.target} interactive={interactive} />
    </PaneBoundary>
  );
}

/** What a tile shows for a seat: a sub-agent's conversation, else its terminal (#14265). */
export function SeatPane({ project, seat, interactive }: { project: string; seat: SeatView; interactive: boolean }) {
  return seat.agentInfo ? <SubagentPane key={seat.key} project={project} seat={seat} /> : <SeatTerminal project={project} seat={seat} interactive={interactive} />;
}

function TabBody({ tab, project, seat, diff }: { tab: WorkTab; project: string; seat: SeatView; diff: DiffState }) {
  if (tab === "terminal") {
    return <div className="flex min-h-[360px] min-w-0 flex-1 flex-col bg-[var(--v2-terminal)]"><SeatTerminal project={project} seat={seat} interactive /></div>;
  }
  if (seat.isHelper) return <NotWired title="Changes" line="Helpers keep their output in the terminal." />;
  if (seat.isOrchestrator) return <NotWired title="Changes" line="The orchestrator works in the project checkout; review it in the Changes column on the left." />;
  if (seat.machine) return <NotWired title="Changes" line={`${seat.label} runs on ${seat.machine}; its diff is not readable from here yet.`} />;
  return <Suspense fallback={<div className="p-4 text-v2-base text-[var(--v2-muted)]">Loading the diff view</div>}><ChangesTab state={diff} seatName={seat.label} /></Suspense>;
}

export function WorkArea({ client, project, seat, holds, diff, tab, messageRef, onDecided, onBrowserLoading, browserMax, onBrowserMax, previews = [], messageDraft, showActions = true }: {
  previews?: BrowserPreview[];
  /** Developer keeps approval and messaging in the bottom Activity panel. */
  showActions?: boolean;
  /** #14619: words the editor's Send to seat put in this seat's message line */
  messageDraft?: { text: string; nonce: number };
  client: HubClient; project: string; seat: SeatView; holds: FileHold[]; diff: DiffState;
  tab: WorkTab; messageRef: RefObject<HTMLInputElement | null>; onDecided: () => void;
  onBrowserLoading: (loading: boolean) => void; browserMax: boolean; onBrowserMax: (m: boolean) => void;
}) {
  // #14265: a sub-agent is read-only, so its pane has no Terminal and Changes tabs, no approval and no message box.
  if (seat.agentInfo && tab !== "browser") return <div className="flex min-h-0 flex-1 flex-col"><SubagentPane key={seat.key} project={project} seat={seat} /></div>;
  // #14505: maximized, the browser is the whole column — no seat bar, no approval, no message line.
  const browserOnly = browserMax && tab === "browser";
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* SeatTabs artboard 24 specifies a 10px frame, between the standard 8px and 12px radii. */}
      <div data-seat-content style={{ borderRadius: 10 }} className="mx-2.5 mb-2.5 flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden border border-[var(--v2-edge)]">
        {tab === "browser"
          ? <BrowserTab onLoadingChange={onBrowserLoading} previews={previews} project={project} maximized={browserMax} onMaximize={onBrowserMax} />
          : <TabBody tab={tab} project={project} seat={seat} diff={diff} />}
      </div>
      {showActions && !browserOnly && <Approval client={client} holds={holds} seatName={seat.label} onDecided={onDecided} />}
      {/* #14254: the orchestrator is spoken to in the chat panel, so its pane carries no message box. */}
      {showActions && !browserOnly && takesSeatMessage(seat) && <SeatMessage key={seat.key} client={client} project={project} seat={seat} inputRef={messageRef} draft={messageDraft} />}
    </div>
  );
}
