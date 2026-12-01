// The heavy panes the Workspace mounts, injectable so tests substitute faithful stand-ins (#13987).
// #14619: the file editor joined them; Monaco loads lazily, outside every other screen.
import { createContext, lazy, useContext, type ComponentProps, type ComponentType } from "react";
import type { FileEditorProps } from "../Code/FileEditor";
import { TerminalPane } from "../../../features/workspace/TerminalPane";
import { PreviewTerminal } from "./PreviewTerminal";
import { RightPanel } from "./RightPanel";

export type WorkspacePanes = {
  TerminalPane: ComponentType<ComponentProps<typeof TerminalPane>>;
  RightPanel: ComponentType<ComponentProps<typeof RightPanel>>;
  FileEditor: ComponentType<FileEditorProps>;
};

export const DEFAULT_PANES: WorkspacePanes = { TerminalPane: PreviewTerminal, RightPanel, FileEditor: lazy(() => import("../Code/FileEditor")) };

export const WorkspacePanesContext = createContext<WorkspacePanes>(DEFAULT_PANES);

export const usePanes = () => useContext(WorkspacePanesContext);
