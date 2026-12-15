import type { RefObject } from "react";
import type { FileHold, HubClient } from "../../../shared/api/client";
import { Approval } from "./Approval";
import type { SeatView } from "./seatModel";
import { SeatPane } from "./SeatPane";

export function SeatActivity({ client, project, seat, holds, onDecided, messageRef, draft }: {
  client: HubClient; project: string; seat: SeatView | undefined; holds: FileHold[]; onDecided: () => void;
  messageRef: RefObject<HTMLInputElement | null>; draft?: { text: string; nonce: number };
}) {
  if (!seat) return <div className="p-4 text-v2-body text-[var(--v2-muted)]">Pick a seat in the strip above to watch its session here.</div>;
  return (
    <div data-testid="seat-agent" data-seat={seat.key} className="flex h-full min-h-0 flex-col">
      <div data-seat-content className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden border-t border-[var(--v2-edge)] bg-[var(--v2-terminal)]">
        <SeatPane project={project} seat={seat} interactive={!seat.agentInfo} client={client} messageRef={messageRef} draft={draft} />
      </div>
      {!seat.agentInfo && <Approval client={client} holds={holds} seatName={seat.label} onDecided={onDecided} />}
    </div>
  );
}
