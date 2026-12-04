import { Pin } from "lucide-react";
import { Avatar } from "../../ui/Avatar";
import type { ComponentProps } from "react";
import { TabBar } from "../Code/TabBar";
import { SeatBar } from "./SeatBar";
import type { Workbench } from "./workbench";

/** The center's navigation stays visible while either its seat or a document is showing. */
export function CenterTabs({ bench, docsShown, onDocument, onSearch, seatBar, onReview }: {
  bench: Workbench; docsShown: boolean; onDocument: (id: string) => void; onSearch: () => void;
  seatBar?: ComponentProps<typeof SeatBar>;
  /** #14621: Mixed pins a Review tab that brings the seat's review back over the documents. */
  onReview?: () => void;
}) {
  const { docs } = bench;
  const pinned = onReview ? <button type="button" role="tab" aria-selected={!docsShown} onClick={onReview}
    className={`flex h-9 shrink-0 items-center gap-2 border-0 border-r border-t-2 border-r-[var(--v2-edge)] px-3 text-v2-body ${docsShown ? "border-t-transparent bg-transparent text-[var(--v2-muted)]" : "border-t-[var(--v2-accent)] bg-[var(--v2-bg)] text-[var(--v2-text)]"}`}>
    Review<Pin size={12} aria-hidden className="shrink-0" />
  </button> : seatBar && <button type="button" role="tab" aria-selected={!docsShown} aria-label={`${seatBar.seat.label} agent tab`}
    onClick={() => seatBar.onTab("terminal")} title={seatBar.seat.label}
    className={`flex h-9 min-w-0 max-w-40 items-center gap-2 border-0 border-r border-t-2 border-r-[var(--v2-edge)] px-3 text-v2-body ${docsShown ? "border-t-transparent bg-transparent text-[var(--v2-muted)]" : "border-t-[var(--v2-accent)] bg-[var(--v2-bg)] text-[var(--v2-text)]"}`}>
    <span className="shrink-0"><Avatar name={seatBar.seat.session} llm={seatBar.seat.brand} size={18} /></span>
    <span className="min-w-0 truncate">{seatBar.seat.label}</span><Pin size={12} aria-hidden className="shrink-0" />
  </button>;
  const documents = <TabBar pinned={pinned} tabs={docs.tabs} activeId={docsShown ? docs.activeId : null} dirty={docs.dirty} confirmId={docs.confirmId}
    onActivate={onDocument} onRequestClose={docs.requestClose} onConfirmClose={docs.confirmClose} onCancelClose={docs.cancelClose} onNew={onSearch} />;
  return <div data-center-tabs className="min-w-0 shrink-0">{documents}{seatBar && !docsShown && <SeatBar {...seatBar} />}</div>;
}
