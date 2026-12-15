import { Icon as UIIcon } from "../../ui/Icon";
import { Pin } from "lucide-react";
import { Tabs, type TabSpec } from "../../ui/Tabs";
import { Avatar } from "../../ui/Avatar";
import type { ComponentProps, ReactNode } from "react";
import { TabBar } from "../Code/TabBar";
import { SeatBar } from "./SeatBar";
import type { Workbench } from "./workbench";

/** The center's navigation stays visible while switching between reviews and documents. */
export function CenterTabs({ bench, docsShown, reviewShown, reviews, onDocument, onSearch, seatBar, onReview }: {
  bench: Workbench; docsShown: boolean; onDocument: (id: string) => void; onSearch: () => void;
  reviews?: ReactNode; reviewShown?: boolean;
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
    tabs={[pinnedTab]} activeId={docsShown || reviewShown ? null : pinnedTab.id}
    onSelect={() => { if (onReview) onReview(); else seatBar?.onTab("terminal"); }}
    barClassName="h-9 max-w-40 border-b-0" />;
  const documents = <TabBar pinned={reviews ? undefined : pinned} tabs={docs.tabs} activeId={docsShown ? docs.activeId : null} dirty={docs.dirty} confirmId={docs.confirmId}
    onActivate={onDocument} onRequestClose={docs.requestClose} onConfirmClose={docs.confirmClose} onCancelClose={docs.cancelClose} onNew={onSearch} />;
  return <div data-center-tabs className="min-w-0 shrink-0">
    <div className="flex min-w-0 flex-wrap items-start bg-[var(--v2-chrome)]">
      {reviews && <div className="flex min-w-0 flex-[1_1_19rem]">
        {pinned}
        <div className="min-w-0 flex-1">{reviews}</div>
      </div>}
      <div className={reviews && !docs.tabs.length ? "ml-auto w-32" : "min-w-0 flex-[1_1_19rem]"}>{documents}</div>
    </div>
    {seatBar && !docsShown && !reviewShown && <SeatBar {...seatBar} />}
  </div>;
}
