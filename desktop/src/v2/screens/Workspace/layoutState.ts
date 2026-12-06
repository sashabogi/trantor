// The Workspace columns' desired sizes, saved per project and layout, fed through the shared allocator (#14618).
// Desired sizes are what the person dragged; the allocator clamps them to the window without writing them back.
import { useCallback, useEffect, useLayoutEffect, useState, type RefObject } from "react";
import { layoutOf, useShellMode, type LayoutName } from "../../shell/shellMode";
import { useRegisterCommands } from "../../shell/commands";
import { DEFAULT_SIZES, MINIMA, allocateColumns } from "../../ui/layoutAllocator";
import type { ColumnFrame } from "./SideColumn";

export type Side = "left" | "chat";
export type Dimension = Side | "bottom";
export type ColumnSizes = { left: number; chat: number; bottom: number };
const SIZE_EVENT = "v2-layout-size";

export const sizeKey = (layout: LayoutName, project: string, dim: Dimension) => `trantor.v2.layout.v1.${layout}.${project}.${dim}`;
/** The global keys the columns used before sizes were kept per project and layout. */
export const LEGACY_KEYS = {
  left: "trantor.v2.workspace.filesWidth",
  chat: "trantor.v2.workspace.chatWidth",
  bottom: "trantor.v2.bottomPanel.height",
};
const DIMENSIONS: Dimension[] = ["left", "chat", "bottom"];

function readNumber(key: string, min: number): number | null {
  try {
    const raw = localStorage.getItem(key);
    const n = raw === null ? NaN : Number(raw);
    return Number.isFinite(n) && n >= min ? Math.round(n) : null;
  } catch { return null; }
}

function write(key: string, value: number) {
  try { localStorage.setItem(key, String(Math.round(value))); } catch { /* storage blocked: the size lasts the session */ }
}

/** The saved sizes; a dimension never saved here is seeded once from the old global key, never over a saved one. */
export function readSizes(project: string, layout: LayoutName): ColumnSizes {
  const out: ColumnSizes = { ...DEFAULT_SIZES };
  for (const dim of DIMENSIONS) {
    const saved = readNumber(sizeKey(layout, project, dim), MINIMA[dim]);
    if (saved !== null) { out[dim] = saved; continue; }
    const legacy = readNumber(LEGACY_KEYS[dim], MINIMA[dim]);
    if (legacy === null) continue;
    out[dim] = legacy;
    write(sizeKey(layout, project, dim), legacy);
  }
  return out;
}

/** Desired sizes for one project and layout: live values while dragging, saved on commit and reset. */
export function useLayoutSizes(project: string, layout: LayoutName) {
  const scope = `${layout}\u0000${project}`;
  const [held, setHeld] = useState(() => ({ scope, sizes: readSizes(project, layout) }));
  let sizes = held.sizes;
  if (held.scope !== scope) {
    sizes = readSizes(project, layout);
    setHeld({ scope, sizes });
  }
  useEffect(() => {
    const sync = (event: Event) => {
      if (!(event instanceof CustomEvent) || event.detail.scope !== scope) return;
      const { dim, value } = event.detail;
      setHeld(h => ({ ...h, sizes: { ...h.sizes, [dim]: value } }));
    };
    window.addEventListener(SIZE_EVENT, sync);
    return () => window.removeEventListener(SIZE_EVENT, sync);
  }, [scope]);
  const setLive = useCallback((dim: Dimension, value: number) => {
    setHeld(h => ({ ...h, sizes: { ...h.sizes, [dim]: value } }));
  }, []);
  const commit = useCallback((dim: Dimension, value: number) => {
    setHeld(h => ({ ...h, sizes: { ...h.sizes, [dim]: value } }));
    write(sizeKey(layout, project, dim), value);
    window.dispatchEvent(new CustomEvent(SIZE_EVENT, { detail: { scope, dim, value } }));
  }, [layout, project, scope]);
  const reset = useCallback((dim: Dimension) => commit(dim, DEFAULT_SIZES[dim]), [commit]);
  const resetAll = useCallback(() => { for (const dim of DIMENSIONS) commit(dim, DEFAULT_SIZES[dim]); }, [commit]);
  return { sizes, setLive, commit, reset, resetAll };
}

/** The element's width, followed through window resizes and, where the platform has one, a ResizeObserver. */
export function useContainerWidth(ref: RefObject<HTMLElement | null>): number {
  const measure = useCallback(() => ref.current?.getBoundingClientRect().width || window.innerWidth, [ref]);
  const [width, setWidth] = useState(() => window.innerWidth);
  useLayoutEffect(() => { setWidth(measure()); }, [measure]);
  useEffect(() => {
    const update = () => setWidth(measure());
    window.addEventListener("resize", update);
    const observer = "ResizeObserver" in window && ref.current ? new ResizeObserver(update) : null;
    if (observer && ref.current) observer.observe(ref.current);
    return () => { window.removeEventListener("resize", update); observer?.disconnect(); };
  }, [measure, ref]);
  return width;
}

type OpenState = { open: boolean; setOpen: (open: boolean) => void };

/** Both side columns' frames for this project and the shell's layout, plus the Reset layout command. */
export function useWorkspaceColumns(project: string, workspace: RefObject<HTMLElement | null>, files: OpenState, chat: OpenState) {
  const layout = layoutOf(useShellMode());
  const { sizes, setLive, commit, reset, resetAll } = useLayoutSizes(project, layout);
  const alloc = allocateColumns(useContainerWidth(workspace), { open: files.open, desired: sizes.left }, { open: chat.open, desired: sizes.chat });
  const narrow = alloc.mode === "drawers";
  const [drawerState, setDrawer] = useState<Side | null>(null);
  const drawer = narrow ? drawerState : null;
  useEffect(() => { if (!narrow) setDrawer(null); }, [narrow]);
  useEffect(() => {
    if (!drawer) return;
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") setDrawer(null); };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [drawer]);
  useRegisterCommands([{ id: "view.resetLayout", title: "Reset layout", group: "View", run: resetAll }]);
  const column = (side: Side, state: OpenState) => {
    const shown = narrow ? drawer === side : state.open;
    const show = (open: boolean) => {
      if (!narrow) state.setOpen(open);
      else setDrawer(d => (open ? side : d === side ? null : d));
    };
    const frame: ColumnFrame = {
      placement: narrow ? (shown ? "drawer" : "rail") : shown ? "open" : "rail",
      width: alloc[side], min: MINIMA[side], max: side === "left" ? alloc.leftMax : alloc.chatMax,
      onLive: w => setLive(side, w), onCommit: w => commit(side, w), onReset: () => reset(side),
      onExpand: () => show(!shown),
    };
    return { frame, shown, show };
  };
  return { narrow, files: column("left", files), chat: column("chat", chat) };
}
