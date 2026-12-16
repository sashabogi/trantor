import { useActivePane } from "../../ui/useActivePane";
// The frame both Workspace side columns share: docked with a splitter, a rail, or a rail plus an overlay drawer (#14618).
// #14250: the pane is a panel inside a plain wrapper, so the splitter strip can live in the gap outside the border.
import type { ReactNode } from "react";
import { IconButton } from "../../ui/IconButton";
import { Splitter } from "../../ui/Splitter";

export type ColumnFrame = {
  /** A drawer is the rail with the column laid over the centre, for windows below the sum of the minima. */
  placement: "open" | "rail" | "drawer";
  width: number; min: number; max: number;
  onLive: (width: number) => void;
  onCommit: (width: number) => void;
  onReset: () => void;
  /** The rail's button: open the docked column, or toggle the drawer in a narrow window. */
  onExpand: () => void;
};

export type SideColumnLabels = { rail: string; column: string; drawer: string; resize: string; expand: string; expandTitle: string };

type Props = { hideRail?: boolean; frame: ColumnFrame; side: "left" | "right"; railWidth: number; working?: boolean; icon: ReactNode; labels: SideColumnLabels; children: ReactNode };

export function SideColumn({ hideRail = false, frame, side, railWidth, working, icon, labels, children }: Props) {
  const pane = useActivePane(working);
  const splitter = (
    <Splitter orientation="columns" edge={side === "left" ? "right" : "left"} label={labels.resize} title="Drag to resize, double-click to reset"
      value={frame.width} min={frame.min} max={frame.max} onChange={frame.onLive} onCommit={frame.onCommit} onReset={frame.onReset} />
  );
  const body = (
    <div {...pane} data-ws-column className="flex min-h-0 w-full flex-1 flex-col overflow-hidden rounded-lg bg-[var(--v2-panel)]">
      {children}
    </div>
  );
  if (frame.placement === "open") {
    return (
      <aside aria-label={labels.column} style={{ width: frame.width, minWidth: frame.min }} className="relative flex min-h-0 shrink-0 flex-col">
        {body}{splitter}
      </aside>
    );
  }
  const rail = (
    <aside {...pane} data-ws-column aria-label={labels.rail} style={{ width: railWidth }}
      className="flex min-h-0 shrink-0 flex-col items-center overflow-hidden rounded-lg bg-[var(--v2-panel)] py-2">
      <IconButton label={labels.expand} title={labels.expandTitle} size={30} onClick={frame.onExpand}>{icon}</IconButton>
    </aside>
  );
  if (frame.placement === "rail") return hideRail ? null : rail;
  return (
    <>
      {!hideRail && rail}
      <aside aria-label={labels.drawer} data-drawer={side} style={{ width: frame.width, maxWidth: "calc(100% - 12px)" }}
        className={`absolute bottom-[6px] top-[6px] z-40 flex min-h-0 flex-col shadow-xl ${side === "left" ? "left-[6px]" : "right-[6px]"}`}>
        {body}{splitter}
      </aside>
    </>
  );
}
