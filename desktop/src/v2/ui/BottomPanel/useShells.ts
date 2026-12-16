// React view of the project shell store: one snapshot per project, plus its actions (#14080).
import { useCallback, useSyncExternalStore } from "react";
import { createShellStore, DEFAULT_SHELL_DEPS, type ProjectShells, type ShellStore } from "./shellStore";
import { createXtermShell } from "./xtermShell";

import { CHECKOUT_SEAT, observePreviewOutput } from "../../screens/Workspace/previewStore";

export const shellStore: ShellStore = createShellStore({
  ...DEFAULT_SHELL_DEPS, createSession: createXtermShell,
  open(project, write) {
    const scan = observePreviewOutput(project, CHECKOUT_SEAT);
    return DEFAULT_SHELL_DEPS.open(project, bytes => { scan(bytes); write(bytes); });
  },
});

export function useShells(project: string, store: ShellStore = shellStore): ProjectShells & {
  open: () => void; restart: (sub: number) => void; kill: (sub: number) => void; select: (sub: number) => void; fit: (sub: number) => void;
} {
  const snapshot = useSyncExternalStore(store.subscribe, () => store.get(project));
  const open = useCallback(() => { void store.open(project); }, [store, project]);
  const restart = useCallback((sub: number) => { void store.restart(project, sub); }, [store, project]);
  const kill = useCallback((sub: number) => store.kill(project, sub), [store, project]);
  const select = useCallback((sub: number) => store.select(project, sub), [store, project]);
  const fit = useCallback((sub: number) => store.fit(project, sub), [store, project]);
  return { ...snapshot, open, restart, kill, select, fit };
}
