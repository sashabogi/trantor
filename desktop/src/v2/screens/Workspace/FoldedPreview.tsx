import { Globe } from "lucide-react";
import type { ReactNode } from "react";
import { Icon } from "../../ui/Icon";
import { useEscape } from "../../ui/useEscape";
import { previewName, previewPort, type SeatPreview } from "./previewStore";

export function FoldedPreview({ active, peek, setPeek, children }: {
  active?: SeatPreview; peek: boolean; setPeek: (value: boolean) => void; children: ReactNode;
}) {
  useEscape(() => setPeek(false), peek, 10);
  const title = active ? `${previewName(active)} :${previewPort(active)}` : "Browser";
  return <>
    <button type="button" aria-label={`${peek ? "Fold" : "Peek"} preview · ${title}`} aria-expanded={peek}
      onClick={() => setPeek(!peek)} title={peek ? "Fold preview" : "Peek at preview"}
      className="v2-hover flex w-8 shrink-0 flex-col items-center gap-2 overflow-hidden rounded-lg border border-[var(--v2-edge)] bg-[var(--v2-panel)] py-3 text-v2-small text-[var(--v2-text-2)]">
      <Icon icon={Globe} size={16} aria-hidden />
      <span className="font-semibold [writing-mode:vertical-rl]">Preview</span>
      {active && <span aria-hidden className={`size-1.5 shrink-0 rounded-full ${active.running ? "bg-[var(--v2-ok)]" : "bg-[var(--v2-bad)]"}`} />}
      <span className="v2-mono truncate [writing-mode:vertical-rl]">{title}</span>
    </button>
    {peek && <aside aria-label="Preview peek" className="absolute inset-y-[6px] right-11 z-50 flex w-[min(520px,calc(100%-52px))] min-w-0 flex-col overflow-hidden rounded-lg border border-[var(--v2-edge-2)] bg-[var(--v2-panel)] shadow-xl">
      {children}
    </aside>}
  </>;
}
