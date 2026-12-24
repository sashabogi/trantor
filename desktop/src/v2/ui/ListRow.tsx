import { Icon as UIIcon } from "./Icon";
// #14344: the one row every list in the sidebar shares: 24px, name first, meta truncating first, actions in
// a column that is only hidden until hover, so nothing reflows.
import type { ComponentPropsWithoutRef, ReactNode } from "react";
import { Check } from "lucide-react";
import "./appearance.css";

/** Left padding in px: 8, plus 12 per depth level. */
export const rowIndent = (depth: number): number => 8 + depth * 12;

/** Hover, selected bar and focus ring, shared with the Explorer's own treeitem rows. */
export const LIST_ROW_SURFACE = [
  "v2-reading-row group relative flex min-h-6 min-w-0 items-center gap-1.5 pr-2 text-v2-body text-[var(--v2-text)]",
  "data-[selected=true]:bg-[var(--v2-accent-soft)]",
  "before:absolute before:inset-y-1 before:left-0 before:w-[3px] before:bg-transparent data-[selected=true]:before:bg-[var(--v2-accent)]",
  "has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-[var(--v2-accent)]",
  "focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--v2-accent)]",
].join(" ");

const ACTIONS_COLUMN = "flex shrink-0 items-center gap-1";

type RowMainProps = Omit<ComponentPropsWithoutRef<"button">, "className" | "children"> & {
  "data-scope-row"?: string;
  "data-agent-row"?: string;
  "data-agent-file"?: string;
  /** #13938: a remote seat's changed file, whose diff opens read-only over ssh */
  "data-remote-file"?: string;
  "data-sha"?: string;
  "data-new"?: true;
  /** #14697: the landed file whose diff this row opens */
  "data-landed-file"?: string;
  /** #14730: a seat in Mixed mode's Waiting for your review group */
  "data-review-row"?: string;
  /** #14730: a seat row's Land button target in Developer mode */
  "data-land-row"?: string;
};

type RowShellProps = Omit<ComponentPropsWithoutRef<"div">, "className" | "children"> & {
  "data-change"?: string;
  "data-stash"?: string;
  /** #18107: a direct agent row under Branches and seats */
  "data-direct-agent"?: string;
};

export type ListRowProps = {
  depth?: number;
  /** left padding in px, when the row aligns to something other than the depth scale */
  indent?: number;
  leading?: ReactNode;
  name: ReactNode;
  /** faint, truncates before the name does */
  meta?: ReactNode;
  trailing?: ReactNode;
  actions?: ReactNode;
  /** the far-right status letter */
  end?: ReactNode;
  selected?: boolean;
  className?: string;
  mainClassName?: string;
  /** makes the left cluster one button; its attributes land on that button */
  main?: RowMainProps;
  shell?: RowShellProps;
};

export function ListRow({ depth = 0, indent, leading, name, meta, trailing, actions, end, selected = false, className = "", mainClassName = "", main, shell }: ListRowProps) {
  const body = (
    <>
      {selected && <UIIcon icon={Check} data-selection-check size={14} aria-hidden className="shrink-0 text-[var(--v2-accent-text)]" />}{leading}
      {/* The name keeps its width (capped so a very long one still truncates); the folder takes what is
          left and is the first thing to go. #14803: the meta and spacer have no basis, so the name only
          shrinks once they are gone, and it gives way before the trailing stats are clipped. */}
      <span data-row-name className="min-w-0 max-w-[70%] truncate">{name}</span>
      {meta ? <span data-row-meta className="min-w-0 flex-1 truncate text-v2-small text-[var(--v2-muted)]">{meta}</span> : null}
      <span className="flex-1" />
      {trailing}
    </>
  );
  const cluster = "flex h-full min-w-0 flex-1 items-center gap-1.5";
  return (
    <div {...shell} data-selected={selected || undefined} data-actionable={!!main} className={`${LIST_ROW_SURFACE} ${className}`}
      style={{ paddingLeft: indent ?? rowIndent(depth) }}>
      {main
        ? <button type="button" {...main} aria-current={selected ? "true" : undefined} className={`${cluster} border-0 bg-transparent p-0 text-left text-inherit focus-visible:outline-none ${mainClassName}`}>{body}</button>
        : <div className={cluster}>{body}</div>}
      {actions ? <span data-row-actions className={ACTIONS_COLUMN}>{actions}</span> : null}
      {end ? <span className="flex shrink-0 items-center">{end}</span> : null}
    </div>
  );
}
