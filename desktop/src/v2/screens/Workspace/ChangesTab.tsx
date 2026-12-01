// The Changes tab: the seat's real diff, read only (#13987). #14619: drawn by the one v2 diff
// renderer the documents use, whose per-file headers replace the separate changed-file list.
import { useMemo, useState } from "react";
import { DiffView, type DiffLayout } from "../Code/DiffView";
import { parseUnifiedDiff } from "../Code/diff";
import type { DiffState } from "./useSeatDiff";

export default function ChangesTab({ state, seatName, onAddToChat = () => {} }: { state: DiffState; seatName: string; onAddToChat?: (text: string) => void }) {
  const { diff, error } = state;
  const [layout, setLayout] = useState<DiffLayout>("combined");
  const files = useMemo(() => (diff ? parseUnifiedDiff(diff.patch) : []), [diff]);
  if (!diff) {
    return <div className="p-4 text-v2-base text-[var(--v2-muted)]">{error ?? `Reading ${seatName}'s changes`}</div>;
  }
  if (!diff.files.length) {
    return <div className="p-4 text-v2-base text-[var(--v2-muted)]">{seatName} has no uncommitted changes against {diff.base}.</div>;
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {diff.truncated && <div className="px-3 pt-2 text-v2-small text-[var(--v2-warn)]">The patch was capped at 400KB; this diff is partial.</div>}
      {files.length
        ? <DiffView files={files} layout={layout} onLayout={setLayout} onAddToChat={onAddToChat} />
        : <div className="p-4 text-v2-base text-[var(--v2-muted)]">{diff.files.length} changed {diff.files.length === 1 ? "file has" : "files have"} no text diff to show.</div>}
    </div>
  );
}
