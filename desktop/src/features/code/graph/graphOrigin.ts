// What was opened FROM the graph (#11603), a file, a commit or a question in the chat (#19047), so that place can offer the way back.
export type GraphOrigin = { project: string } & ({ path: string } | { sha: string } | { question: true });
export type GraphPlace = { path?: string | null; sha?: string | null; question?: true };

/** Whether what is on screen is what the graph opened. */
export function isGraphPlace(origin: GraphOrigin, at: GraphPlace): boolean {
  return "path" in origin ? origin.path === at.path : "sha" in origin ? origin.sha === at.sha : at.question === true;
}

/** Cmd+[ (browser-style back). */
export function isGraphBackKey(e: { metaKey: boolean; ctrlKey: boolean; key: string }): boolean {
  return (e.metaKey || e.ctrlKey) && e.key === "[";
}
