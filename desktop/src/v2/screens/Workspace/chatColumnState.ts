// Open state of the Workspace side columns (chat on the right, files on the left), persisted per user (#13987 drill).
// #14618: their widths moved to layoutState, per project and layout.
import { useCallback, useState } from "react";
import { readMode } from "../../shell/shellMode";

export const OPEN_KEY = "trantor.v2.workspace.chatOpen";
export const FILES_OPEN_KEY = "trantor.v2.workspace.filesOpen";

/** Where one side column keeps its open state, and the state when nothing was stored. */
export type ColumnConfig = { openKey: string; defaultOpen: () => boolean };

export const CHAT_COLUMN: ColumnConfig = { openKey: OPEN_KEY, defaultOpen: () => true };
// #13987 drill: Orchestrator mode keeps files out of the way (a rail); Developer mode opens them. A stored choice wins.
export const FILES_COLUMN: ColumnConfig = { openKey: FILES_OPEN_KEY, defaultOpen: () => readMode() === "developer" };

function readOpen(cfg: ColumnConfig): boolean {
  try {
    const v = localStorage.getItem(cfg.openKey);
    return v === "true" ? true : v === "false" ? false : cfg.defaultOpen();
  } catch { return cfg.defaultOpen(); }
}

function useColumn(cfg: ColumnConfig) {
  const [open, setOpenState] = useState(() => readOpen(cfg));
  const setOpen = useCallback((o: boolean) => {
    setOpenState(o);
    try { localStorage.setItem(cfg.openKey, String(o)); } catch { /* storage blocked: the choice lasts the session */ }
  }, [cfg]);
  return { open, setOpen };
}

export const useChatColumn = () => useColumn(CHAT_COLUMN);
export const useFilesColumn = () => useColumn(FILES_COLUMN);
