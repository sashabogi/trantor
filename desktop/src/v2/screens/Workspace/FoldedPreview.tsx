import type { ReactNode, RefObject } from "react";
import { useShellMode } from "../../shell/shellMode";
import { Splitter } from "../../ui/Splitter";
import { MINIMA } from "../../ui/layoutAllocator";
import { useEscape } from "../../ui/useEscape";
import { useContainerWidth, useLayoutSizes } from "./layoutState";

export function FoldedPreview({ project, workspace, peek, setPeek, children }: {
  project: string; workspace: RefObject<HTMLDivElement | null>;
  peek: boolean; setPeek: (value: boolean) => void; children: ReactNode;
}) {
  const { sizes, setLive, commit, reset } = useLayoutSizes(project, useShellMode(), "preview");
  const max = Math.max(MINIMA.chat, useContainerWidth(workspace) - 12);
  const width = Math.min(max, Math.max(MINIMA.chat, sizes.chat));
  useEscape(() => setPeek(false), peek, 10);
  return peek && <aside aria-label="Preview peek" style={{ width, maxWidth: "calc(100% - 12px)" }}
    className="absolute inset-y-[6px] right-[6px] z-50 flex min-w-0 flex-col rounded-lg border border-[var(--v2-edge-2)] bg-[var(--v2-panel)] shadow-xl">
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg">{children}</div>
    <Splitter orientation="columns" edge="left" label="Resize preview" title="Drag to resize, double-click to reset"
      value={width} min={MINIMA.chat} max={max} onChange={value => setLive("chat", value)}
      onCommit={value => commit("chat", value)} onReset={() => reset("chat")} />
  </aside>;
}
