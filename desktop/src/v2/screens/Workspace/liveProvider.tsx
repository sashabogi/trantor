import { createContext, useContext, type ReactNode } from "react";

const LiveProvider = createContext<string | null>(null);

export function WorkspaceProvider({ agent, children }: { agent: string | null; children: ReactNode }) {
  return <LiveProvider.Provider value={agent}>{children}</LiveProvider.Provider>;
}

export const useWorkspaceProvider = () => useContext(LiveProvider);
