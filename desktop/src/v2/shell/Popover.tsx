import type { ReactNode } from "react";
import { Menu, MenuItem as SharedMenuItem } from "../ui/Menu";

/** Compatibility adapter; keyboard, positioning and dismissal belong to Menu. */
export function Popover({ open, onClose, label, align = "left", children }: {
  open: boolean; onClose: () => void; label: string; align?: "left" | "right"; children: ReactNode;
}) {
  return <Menu {...{ open, onClose, label, align }}>{children}</Menu>;
}

export function MenuItem({ onSelect, children, active, title }: {
  onSelect: () => void; children: ReactNode; active?: boolean; title?: string;
}) {
  return <SharedMenuItem onSelect={onSelect} title={title} kind={active !== undefined ? "radio" : undefined} checked={active}>{children}</SharedMenuItem>;
}
