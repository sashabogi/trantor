import { CircleCheck, CircleDashed, CircleEllipsis, CircleX, LoaderCircle, TriangleAlert } from "lucide-react";
import { Icon, iconSize } from "./Icon";

export type StatusGlyphKind = "working" | "needs" | "done" | "failed" | "idle" | "waiting";

const LABEL = {
  working: "Working",
  needs: "Needs you",
  done: "Done",
  failed: "Failed",
  idle: "Idle or stopped",
  waiting: "Waiting",
} as const satisfies Record<StatusGlyphKind, string>;

const GLYPH = { working: LoaderCircle, needs: TriangleAlert, done: CircleCheck, failed: CircleX, idle: CircleDashed, waiting: CircleEllipsis };
const COLOR = { working: "var(--v2-working)", needs: "var(--v2-warn)", done: "var(--v2-ok)", failed: "var(--v2-bad)", idle: "var(--v2-muted)", waiting: "var(--v2-proposal)" };

export function StatusGlyph({ status, size = 16 }: { status: StatusGlyphKind; size?: number }) {
  return <span data-status-glyph={status} role="img" aria-label={LABEL[status]} className="inline-flex shrink-0" style={{ color: COLOR[status] }}>
    <Icon icon={GLYPH[status]} size={iconSize(size)} />
  </span>;
}
