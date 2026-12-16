// The Workspace columns' desired sizes, saved per project and mode, fed through the shared allocator (#14618).
// Desired sizes are what the person dragged; the allocator clamps them to the window without writing them back.
import { useCallback, useEffect, useLayoutEffect, useState, type RefObject } from "react";
import { useShellMode, type Mode } from "../../shell/shellMode";
import { useRegisterCommands } from "../../shell/commands";
import { DEFAULT_SIZES, MINIMA, allocateColumns } from "../../ui/layoutAllocator";
import type { ColumnFrame } from "./SideColumn";

export type Side = "left" | "chat";
export type Dimension = Side | "bottom";
export type ColumnSizes = { left: number; chat: number; bottom: number };
const SIZE_EVENT = "v2-layout-size";
type RightPane = "chat" | "preview";
type SizeChange = { mode: Mode; project?: string; dim: Dimension; value: number; right?: RightPane };

export const sizeKey = (mode: Mode, project: string, dim: Dimension | "preview") => `trantor.v2.layout.v1.${mode}.${project}.${dim}`;
const defaultKey = (mode: Mode, side: Side) => `trantor.v2.layout.defaults.v1.${mode}.${side}`;
/** The global keys the columns used before sizes were kept per project and mode. */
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

function write(key: string, value: number): boolean {
  try { localStorage.setItem(key, String(Math.round(value))); return true; } catch { return false; }
}

function configuredWidth(mode: Mode, dim: Dimension) {
  return dim === "bottom" ? null : readNumber(defaultKey(mode, dim), MINIMA[dim]);
}

export function defaultSize(mode: Mode, dim: Dimension) {
  return configuredWidth(mode, dim) ?? DEFAULT_SIZES[dim];
}

export function saveDefaultWidth(mode: Mode, dim: Side, value: number): boolean {
  if (!Number.isSafeInteger(value) || value < MINIMA[dim] || !write(defaultKey(mode, dim), value)) return false;
  window.dispatchEvent(new CustomEvent<SizeChange>(SIZE_EVENT, { detail: { mode, dim, value } }));
  return true;
}

function storageKey(mode: Mode, project: string, dim: Dimension, right: RightPane) {
  return sizeKey(mode, project, dim === "chat" ? right : dim);
}

/** Project overrides win. Explicit mode defaults supersede the old global widths for unconfigured projects. */
export function readSizes(project: string, mode: Mode, right: RightPane = "chat"): ColumnSizes {
  const out: ColumnSizes = { ...DEFAULT_SIZES };
  for (const dim of DIMENSIONS) {
    const saved = readNumber(storageKey(mode, project, dim, right), MINIMA[dim]) ?? configuredWidth(mode, dim);
    if (saved !== null) { out[dim] = saved; continue; }
    const legacy = readNumber(LEGACY_KEYS[dim], MINIMA[dim]);
    if (legacy === null) continue;
    out[dim] = legacy;
    write(storageKey(mode, project, dim, right), legacy);
  }
  return out;
}

/** Commit an explicit preview width through the same channel as its drag handle. */
export function savePreviewWidth(project: string, mode: Mode, value: number): void {
  write(sizeKey(mode, project, "preview"), value);
  window.dispatchEvent(new CustomEvent<SizeChange>(SIZE_EVENT, { detail: { mode, project, dim: "chat", value, right: "preview" } }));
}

/** Desired sizes for one project and mode: live values while dragging, saved on commit and reset. */
export function useLayoutSizes(project: string, mode: Mode, right: RightPane = "chat") {
  const scope = `${mode}\u0000${project}\u0000${right}`;
  const [held, setHeld] = useState(() => ({ scope, sizes: readSizes(project, mode, right) }));
  let sizes = held.sizes;
  if (held.scope !== scope) {
    sizes = readSizes(project, mode, right);
    setHeld({ scope, sizes });
  }
  // A pointer drag may finish after a project or mode switch.
  const setLive = useCallback((dim: Dimension, value: number) => {
    setHeld(h => h.scope === scope ? { scope, sizes: { ...h.sizes, [dim]: value } } : h);
  }, [scope]);
  useEffect(() => {
    const sync = (event: Event) => {
      if (!(event instanceof CustomEvent)) return;
      const change: SizeChange = event.detail;
      if (change.mode !== mode) return;
      const { dim, value } = change;
      if (change.project === undefined) {
        if (readNumber(storageKey(mode, project, dim, right), MINIMA[dim]) !== null) return;
      } else if (change.project !== project || (dim === "chat" && (change.right ?? "chat") !== right)) return;
      setLive(dim, value);
    };
    window.addEventListener(SIZE_EVENT, sync);
    return () => window.removeEventListener(SIZE_EVENT, sync);
  }, [mode, project, right, setLive]);
  const commit = useCallback((dim: Dimension, value: number) => {
    write(storageKey(mode, project, dim, right), value);
    window.dispatchEvent(new CustomEvent<SizeChange>(SIZE_EVENT, { detail: { mode, project, dim, value, right } }));
  }, [mode, project, right]);
  const reset = useCallback((dim: Dimension) => commit(dim, defaultSize(mode, dim)), [commit, mode]);
  const resetAll = useCallback(() => { for (const dim of DIMENSIONS) reset(dim); }, [reset]);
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

/** Both side columns' frames for this project and mode, plus the Reset layout command. */
export function useWorkspaceColumns(project: string, workspace: RefObject<HTMLElement | null>, files: OpenState, chat: OpenState, right: RightPane = "chat") {
  const { sizes, setLive, commit, reset, resetAll } = useLayoutSizes(project, useShellMode(), right);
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
