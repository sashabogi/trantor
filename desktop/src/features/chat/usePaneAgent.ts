import { useEffect, useState } from "react";
import type { InvokeArgs } from "@tauri-apps/api/core";

type Invoke = <T>(command: string, args?: InvokeArgs) => Promise<T>;

/** Display identity remains available while transcript/session registration catches up. */
export function usePaneAgent(pane: string | null | undefined, invoke: Invoke): string | null {
  const [observed, setObserved] = useState<{ pane: string; agent: string | null } | null>(null);
  useEffect(() => {
    if (!pane) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    const read = async () => {
      const agent = await invoke<string | null>("pane_agent", { pane }).catch(() => null);
      if (!alive) return;
      setObserved({ pane, agent: agent?.trim() || null });
      timer = setTimeout(read, 2_000);
    };
    void read();
    return () => { alive = false; clearTimeout(timer); };
  }, [pane, invoke]);
  return observed && observed.pane === pane ? observed.agent : null;
}
