import type { ReactNode } from "react";
import { useEscape } from "../../ui/useEscape";
import { type SeatPreview } from "./previewStore";

export function FoldedPreview({ peek, setPeek, children }: {
  active?: SeatPreview; peek: boolean; setPeek: (value: boolean) => void; children: ReactNode;
}) {
  useEscape(() => setPeek(false), peek, 10);
  return <>
    {peek && <aside aria-label="Preview peek" className="absolute inset-y-[6px] right-[6px] z-50 flex w-[min(520px,calc(100%-52px))] min-w-0 flex-col overflow-hidden rounded-lg border border-[var(--v2-edge-2)] bg-[var(--v2-panel)] shadow-xl">
      {children}
    </aside>}
  </>;
}
