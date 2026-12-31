// The one size allocator behind every Splitter in a workspace layout (#14618): each pane keeps its minimum,
// and a desired size is clamped to the room left over, never written back by the clamp.
export type Sizes = { left: number; chat: number; bottom: number };

export const DEFAULT_SIZES = { left: 240, chat: 340, bottom: 220 } satisfies Sizes;
export const MINIMA = { left: 180, center: 360, chat: 320, bottom: 120, editor: 240, live: 320 };
export const RAIL = { left: 40, chat: 44 };
/** The workspace's 6px padding on both sides plus the two 6px gaps between its three panes. */
export const CHROME = 24;
const GUTTER = 6;

const clamp = (value: number, min: number, max: number) => Math.min(Math.max(min, max), Math.max(min, Math.round(value)));

export type ColumnRequest = { open: boolean; desired: number };
export type ColumnAllocation = {
  /** Below the sum of the minima the side columns stop docking and open as overlay drawers. */
  mode: "docked" | "drawers";
  left: number; chat: number;
  leftMax: number; chatMax: number;
};

/** Widths for the side columns in a workspace this wide, keeping every other pane at its minimum. */
export function allocateColumns(container: number, left: ColumnRequest, chat: ColumnRequest): ColumnAllocation {
  const available = Math.max(0, container - CHROME);
  if (available < MINIMA.left + MINIMA.center + MINIMA.chat) {
    const leftMax = Math.max(MINIMA.left, available);
    const chatMax = Math.max(MINIMA.chat, available);
    return { mode: "drawers", left: clamp(left.desired, MINIMA.left, leftMax), chat: clamp(chat.desired, MINIMA.chat, chatMax), leftMax, chatMax };
  }
  const spare = available - MINIMA.center - (left.open ? 0 : RAIL.left) - (chat.open ? 0 : RAIL.chat);
  let l = clamp(left.desired, MINIMA.left, spare - (chat.open ? MINIMA.chat : 0));
  let c = clamp(chat.desired, MINIMA.chat, spare - (left.open ? MINIMA.left : 0));
  const overflow = (left.open ? l : 0) + (chat.open ? c : 0) - spare;
  if (overflow > 0 && left.open && chat.open) {
    const cut = Math.round(overflow * (l - MINIMA.left) / (l - MINIMA.left + c - MINIMA.chat));
    l -= cut;
    c -= overflow - cut;
  }
  return {
    mode: "docked", left: l, chat: c,
    leftMax: Math.max(MINIMA.left, spare - (chat.open ? c : 0)),
    chatMax: Math.max(MINIMA.chat, spare - (left.open ? l : 0)),
  };
}

export type BottomAllocation = { height: number; min: number; max: number };
/** The bottom panel's height in a centre-plus-bottom column this tall: at least 120, leaving `minAbove` above it. */
export function allocateBottom(column: number, desired: number, minAbove = MINIMA.editor): BottomAllocation {
  const max = Math.max(MINIMA.bottom, column - minAbove - GUTTER);
  return { height: clamp(desired, MINIMA.bottom, max), min: MINIMA.bottom, max };
}
