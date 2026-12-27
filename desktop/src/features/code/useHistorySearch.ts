import { useEffect, useState } from "react";
import { historySearch, type HistorySearch, type SessionScope } from "./sessionsApi";

type SearchState = {
  project: string;
  query: string;
  result?: HistorySearch;
  failed?: boolean;
  pending?: boolean;
};

export function useHistorySearch(project: string, scope: SessionScope, query: string) {
  const needle = query.trim();
  const active = scope === "project" && [...needle].length >= 2;
  const [state, setState] = useState<SearchState>();
  useEffect(() => {
    if (!active) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    const search = async (attempt: number) => {
      try {
        const result = await historySearch(project, needle);
        if (!alive) return;
        setState({ project, query: needle, result });
        if (result.indexing && attempt < 3) timer = setTimeout(() => void search(attempt + 1), 1500);
      } catch {
        if (alive) setState({ project, query: needle, failed: true });
      }
    };
    setState({ project, query: needle, pending: true });
    timer = setTimeout(() => void search(0), 250);
    return () => { alive = false; clearTimeout(timer); };
  }, [project, needle, active]);
  return active && state?.project === project && state.query === needle ? state : undefined;
}
