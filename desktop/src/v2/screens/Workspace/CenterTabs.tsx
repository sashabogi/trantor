import { Icon as UIIcon } from "../../ui/Icon";
import { Pin } from "lucide-react";
import { Tabs, type TabSpec } from "../../ui/Tabs";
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
  const pinnedTab: TabSpec | undefined = onReview ? {
    id: "review", label: "Review", sub: <UIIcon icon={Pin} size={12} aria-hidden className="shrink-0" />,
  } : seatBar ? {
    id: "agent", label: seatBar.seat.label, title: seatBar.seat.label,
    ariaLabel: `${seatBar.seat.label} agent tab`,
    leading: <Avatar name={seatBar.seat.session} llm={seatBar.seat.brand} size={18} />,
    sub: <UIIcon icon={Pin} size={12} aria-hidden className="shrink-0" />,
  } : undefined;
  const pinned = pinnedTab && <Tabs variant="documents" label="Pinned view" pane="var(--v2-bg)"
    tabs={[pinnedTab]} activeId={docsShown ? null : pinnedTab.id}
    onSelect={() => { if (onReview) onReview(); else seatBar?.onTab("terminal"); }}
    barClassName="h-full max-w-40 border-b-0" />;
  const documents = <TabBar pinned={pinned} tabs={docs.tabs} activeId={docsShown ? docs.activeId : null} dirty={docs.dirty} confirmId={docs.confirmId}
    onActivate={onDocument} onRequestClose={docs.requestClose} onConfirmClose={docs.confirmClose} onCancelClose={docs.cancelClose} onNew={onSearch} />;
  return <div data-center-tabs className="min-w-0 shrink-0">{documents}{seatBar && !docsShown && <SeatBar {...seatBar} />}</div>;
}
