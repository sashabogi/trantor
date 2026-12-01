import type { ComponentProps } from "react";
import { TabBar } from "../Code/TabBar";
import { SeatBar } from "./SeatBar";
import type { Workbench } from "./workbench";

/** The center's navigation stays visible while either its seat or a document is showing. */
export function CenterTabs({ bench, docsShown, onDocument, onSearch, seatBar }: {
  bench: Workbench; docsShown: boolean; onDocument: (id: string) => void; onSearch: () => void;
  seatBar?: Omit<ComponentProps<typeof SeatBar>, "documents">;
}) {
  const { docs } = bench;
  const documents = <TabBar tabs={docs.tabs} activeId={docsShown ? docs.activeId : null} dirty={docs.dirty} confirmId={docs.confirmId}
    onActivate={onDocument} onRequestClose={docs.requestClose} onConfirmClose={docs.confirmClose} onCancelClose={docs.cancelClose} onNew={onSearch} />;
  return seatBar ? <SeatBar {...seatBar} documents={documents} /> : <div data-center-tabs className="flex min-w-0 shrink-0">{documents}</div>;
}
