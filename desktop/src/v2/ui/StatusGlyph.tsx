import { CircleCheck, CircleDashed, CircleX, LoaderCircle, TriangleAlert } from "lucide-react";
import { Icon, iconSize } from "./Icon";

export type StatusGlyphKind = "working" | "needs" | "done" | "failed" | "idle";

const LABEL = {
  working: "Working",
  needs: "Needs you",
  done: "Done",
  failed: "Failed",
  idle: "Idle or stopped",
} as const satisfies Record<StatusGlyphKind, string>;

const GLYPH = { working: LoaderCircle, needs: TriangleAlert, done: CircleCheck, failed: CircleX, idle: CircleDashed };
const COLOR = { working: "var(--v2-working)", needs: "var(--v2-warn)", done: "var(--v2-ok)", failed: "var(--v2-bad)", idle: "var(--v2-muted)" };

export function StatusGlyph({ status, size = 16 }: { status: StatusGlyphKind; size?: number }) {
  return <span data-status-glyph={status} role="img" aria-label={LABEL[status]} className="inline-flex shrink-0" style={{ color: COLOR[status] }}>
    <Icon icon={GLYPH[status]} size={iconSize(size)} />
  </span>;
}
