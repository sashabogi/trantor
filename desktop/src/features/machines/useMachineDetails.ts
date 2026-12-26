// One read of each machine when the page opens and after a task, never a poll over SSH (#18436).
import { useCallback, useEffect, useRef, useState } from "react";
import { machineApi } from "./api";
import type { MachineShow } from "./pageModel";

export type Detail = { loading: boolean; show?: MachineShow; error?: string };

export function useMachineDetails(labels: readonly string[], read: (label: string) => Promise<MachineShow> = machineApi.show) {
  const [details, setDetails] = useState<Record<string, Detail>>({});
  const reading = useRef(new Set<string>());
  const again = useRef(new Set<string>());
  const asked = useRef(new Set<string>());
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  // Each machine reads on its own, so a silent one never holds back the rest.
  const refresh = useCallback(async (label: string) => {
    if (reading.current.has(label)) { again.current.add(label); return; }
    reading.current.add(label);
    do {
      again.current.delete(label);
      setDetails(all => ({ ...all, [label]: { ...all[label], loading: true, error: undefined } }));
      try {
        const show = await read(label);
        if (alive.current) setDetails(all => ({ ...all, [label]: { loading: false, show } }));
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        if (alive.current) setDetails(all => ({ ...all, [label]: { ...all[label], loading: false, error: reason } }));
      }
    } while (alive.current && again.current.has(label));
    reading.current.delete(label);
  }, [read]);
  const key = labels.join("|");
  useEffect(() => {
    for (const label of key ? key.split("|") : []) {
      if (asked.current.has(label)) continue;
      asked.current.add(label);
      void refresh(label);
    }
  }, [key, refresh]);
  return { details, refresh };
}
