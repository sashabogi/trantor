import { useCallback, useEffect, useState } from "react";
import { isGraphBackKey, isGraphPlace, type GraphOrigin, type GraphPlace } from "../../features/code/graph/graphOrigin";
import type { Navigate } from "../routes";
import { clearGraphBack, currentGraphBack, watchGraphBack } from "./graphBack";

/** The way back to the graph from `at`, and Cmd+[ for it while that place is `visible`. */
export function useGraphBack(project: string, at: GraphPlace, onNavigate: Navigate, visible: boolean) {
  const [set, setOrigin] = useState<GraphOrigin | null>(currentGraphBack);
  useEffect(() => watchGraphBack(() => setOrigin(currentGraphBack())), []);
  const origin = set?.project === project ? set : null;
  const back = useCallback(() => { clearGraphBack(); onNavigate("graph"); }, [onNavigate]);
  // A field being typed in keeps the key.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!visible || !origin || !isGraphBackKey(e) || e.defaultPrevented) return;
      if (e.target instanceof Element && e.target.closest("textarea, input, .monaco-editor")) return;
      e.preventDefault();
      back();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [origin, back, visible]);
  return { origin: origin && isGraphPlace(origin, at) ? origin : null, back };
}
