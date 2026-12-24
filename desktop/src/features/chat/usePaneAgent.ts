import { useMemo, useSyncExternalStore } from "react";
import type { InvokeArgs } from "@tauri-apps/api/core";
import { TOO_SLOW } from "../../shared/tooSlow";

type Invoke = <T>(command: string, args?: InvokeArgs) => Promise<T>;
const observations = new WeakMap<Invoke, Map<string, ReturnType<typeof observe>>>();
const unknownAgent = () => null;
const noSubscription = () => () => {};

function observe(pane: string, invoke: Invoke) {
  let agent: string | null = null;
  let epoch = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const subscribers = new Set<() => void>();
  const read = async (generation: number) => {
    // A herdr too slow to answer says nothing about the agent, so what was known stays.
    const next = await invoke<string | null>("pane_agent", { pane }).catch(error => (error === TOO_SLOW ? agent : null));
    if (generation !== epoch || !subscribers.size) return;
    const identity = next?.trim() || null;
    if (agent !== identity) { agent = identity; subscribers.forEach(callback => callback()); }
    timer = setTimeout(() => void read(generation), 2_000);
  };
  return {
    snapshot: () => agent,
    subscribe(callback: () => void) {
      subscribers.add(callback);
      if (subscribers.size === 1) void read(++epoch);
      return () => {
        subscribers.delete(callback);
        if (!subscribers.size) { epoch++; clearTimeout(timer); agent = null; }
      };
    },
  };
}

function observation(pane: string, invoke: Invoke) {
  let panes = observations.get(invoke);
  if (!panes) { panes = new Map(); observations.set(invoke, panes); }
  let current = panes.get(pane);
  if (!current) { current = observe(pane, invoke); panes.set(pane, current); }
  return current;
}

// Workspace and Chat share a live read; injected transports keep independent observations.
export function usePaneAgent(pane: string | null | undefined, invoke: Invoke): string | null {
  const current = useMemo(() => pane ? observation(pane, invoke) : null, [pane, invoke]);
  return useSyncExternalStore(current?.subscribe ?? noSubscription, current?.snapshot ?? unknownAgent);
}
