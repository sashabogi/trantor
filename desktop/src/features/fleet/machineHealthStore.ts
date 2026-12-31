import { useMemo, useSyncExternalStore } from "react";
import type { HubClient, MachinesHealthReport } from "../../shared/api/client";
import { keepSame } from "../../shared/keepSame";

const REFRESH_KEY = "trantor.machineHealthRefreshMs";
const refreshListeners = new Set<() => void>();
export function machineHealthRefreshMs(): number {
  try { const n = Number(localStorage.getItem(REFRESH_KEY)); return [10000, 30000, 60000].includes(n) ? n : 10000; }
  catch { return 10000; }
}
export function setMachineHealthRefreshMs(ms: number) {
  if (![10000, 30000, 60000].includes(ms)) return;
  localStorage.setItem(REFRESH_KEY, String(ms));
  refreshListeners.forEach(fn => fn());
}
const subscribeRefresh = (fn: () => void) => { refreshListeners.add(fn); return () => { refreshListeners.delete(fn); }; };
export const useMachineHealthRefreshMs = () => useSyncExternalStore(subscribeRefresh, machineHealthRefreshMs);

type Reading = { value: MachinesHealthReport | null; loaded: boolean; loading: boolean; error: string };
const DAY_MS = 24 * 60 * 60 * 1000;
function ageMask(report: MachinesHealthReport | null, now: number): string {
  if (!report?.machines?.length) return "";
  const staleAfter = report.staleAfterMs || 90_000;
  return report.machines.map(m => `${m.machine}:${now - m.ts > staleAfter ? 1 : 0}:${now - m.ts < DAY_MS ? 1 : 0}`).join("|");
}

/** One snapshot and poll per hub, shared by Home, Agents and the shell. Stop on last unsubscribe. */
function createStore(client: HubClient) {
  let reading: Reading = { value: null, loaded: false, loading: true, error: "" };
  let lastMask = "";
  const listeners = new Set<() => void>(), ticks = new Set<() => void>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let unsubscribeRefresh: (() => void) | undefined;
  let pending: Promise<void> | null = null;
  let generation = 0;
  const publish = (next: Reading) => {
    if (next.value === reading.value && next.loaded === reading.loaded && next.loading === reading.loading && next.error === reading.error) return;
    reading = next;
    listeners.forEach(fn => fn());
  };
  const reload = () => {
    if (pending) return pending;
    const current = generation;
    publish({ ...reading, loading: true });
    // The pinned hub only: a failed read keeps the last heartbeat and its error, it never
    // shows the machines of a hub on 127.0.0.1 in a project pinned elsewhere (#16827).
    const request = client.machinesHealth().then(value => {
      if (current === generation) {
        const stable = keepSame(reading.value, value);
        lastMask = ageMask(stable, Date.now());
        publish({ value: stable, loaded: true, loading: false, error: "" });
      }
    }, error => {
      if (current === generation) publish({ ...reading, loading: false, error: String(error) });
    }).finally(() => { if (current === generation) pending = null; });
    pending = request;
    return request;
  };
  const schedule = () => {
    clearInterval(timer);
    timer = setInterval(() => {
      // Age still advances when an in-flight request hangs or the hub stops answering,
      // without churning subscribers whose machines have not crossed a staleness boundary (#14997).
      const mask = ageMask(reading.value, Date.now());
      if (reading.value && mask !== lastMask) {
        lastMask = mask;
        publish({ ...reading, value: { ...reading.value } });
      }
      ticks.forEach(fn => fn());
      void reload();
    }, machineHealthRefreshMs());
  };
  return {
    ticks,
    getSnapshot: () => reading,
    getValue: () => reading.value,
    reload,
    subscribe(fn: () => void) {
      listeners.add(fn);
      if (listeners.size === 1) { schedule(); unsubscribeRefresh = subscribeRefresh(schedule); void reload(); }
      return () => {
        listeners.delete(fn);
        if (!listeners.size) {
          clearInterval(timer); unsubscribeRefresh?.(); generation++; pending = null; lastMask = "";
          reading = { value: null, loaded: false, loading: true, error: "" };
        }
      };
    },
  };
}
const stores = new Map<string, ReturnType<typeof createStore>>();
function storeFor(client: HubClient) {
  let found = stores.get(client.baseUrl);
  if (!found) { found = createStore(client); stores.set(client.baseUrl, found); }
  return found;
}
/** Calls `fn` at every beat of this hub's machine readings and keeps them beating, so nobody needs a second timer (#19230). */
export function onMachineHealthTick(client: HubClient, fn: () => void): () => void {
  const store = storeFor(client), stop = store.subscribe(() => {});
  store.ticks.add(fn);
  return () => { store.ticks.delete(fn); stop(); };
}
export function useMachineHealthReading(client: HubClient) {
  const store = useMemo(() => storeFor(client), [client.baseUrl]);
  const reading = useSyncExternalStore(store.subscribe, store.getSnapshot);
  return { ...reading, reload: store.reload };
}
export function useMachineHealthValue(client: HubClient): MachinesHealthReport | null {
  const store = useMemo(() => storeFor(client), [client.baseUrl]);
  return useSyncExternalStore(store.subscribe, store.getValue);
}
