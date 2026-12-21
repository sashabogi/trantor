import { createContext, useCallback, useContext, useState, type ReactNode } from "react";

const LiveProvider = createContext<string | null>(null);
const ReportProvider = createContext<((agent: string | null) => void) | null>(null);

// The Chat header already observes pane_agent. Share that observation with the Workspace seats.
export function WorkspaceProvider({ project, children }: { project: string; children: ReactNode }) {
  const [observed, setObserved] = useState<{ project: string; agent: string | null } | null>(null);
  const report = useCallback((agent: string | null) => setObserved({ project, agent }), [project]);
  const agent = observed?.project === project ? observed.agent : null;
  return <ReportProvider.Provider value={report}><LiveProvider.Provider value={agent}>{children}</LiveProvider.Provider></ReportProvider.Provider>;
}

export const useWorkspaceProvider = () => useContext(LiveProvider);
export const useReportProvider = () => useContext(ReportProvider);
