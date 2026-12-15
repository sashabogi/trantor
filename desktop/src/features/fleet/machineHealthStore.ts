import { useMemo, useSyncExternalStore } from "react";
import { HubClient, type MachinesHealthReport } from "../../shared/api/client";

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
/** One snapshot and poll per hub, shared by Home, Agents and the shell. Stop on last unsubscribe. */
function createStore(client: HubClient) {
  let reading: Reading = { value: null, loaded: false, loading: true, error: "" };
  const listeners = new Set<() => void>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let unsubscribeRefresh: (() => void) | undefined;
  let pending: Promise<void> | null = null;
  let generation = 0;
  const publish = (next: Reading) => { reading = next; listeners.forEach(fn => fn()); };
  const reload = () => {
    if (pending) return pending;
    const current = generation;
    const isLocal = /127\.0\.0\.1|localhost/.test(client.baseUrl);
    publish({ ...reading, loading: true });
    const request = client.machinesHealth().catch(error => {
      if (isLocal) throw error;
      return new HubClient("http://127.0.0.1:4477").machinesHealth();
    }).then(value => {
      if (current === generation) publish({ value, loaded: true, loading: false, error: "" });
    }, error => {
      if (current === generation) publish({ ...reading, loading: false, error: String(error) });
    }).finally(() => { if (current === generation) pending = null; });
    pending = request;
    return request;
  };
  const schedule = () => {
    clearInterval(timer);
    timer = setInterval(() => {
      // Age still advances when an in-flight request hangs or the hub stops answering.
      publish({ ...reading });
      void reload();
    }, machineHealthRefreshMs());
  };
  return {
    getSnapshot: () => reading, reload,
    subscribe(fn: () => void) {
      listeners.add(fn);
      if (listeners.size === 1) { schedule(); unsubscribeRefresh = subscribeRefresh(schedule); void reload(); }
      return () => {
        listeners.delete(fn);
        if (!listeners.size) {
          clearInterval(timer); unsubscribeRefresh?.(); generation++; pending = null;
          reading = { value: null, loaded: false, loading: true, error: "" };
        }
      };
    },
  };
}
const stores = new Map<string, ReturnType<typeof createStore>>();
export function useMachineHealthReading(client: HubClient) {
  const store = useMemo(() => {
    let found = stores.get(client.baseUrl);
    if (!found) { found = createStore(client); stores.set(client.baseUrl, found); }
    return found;
  }, [client.baseUrl]);
  const reading = useSyncExternalStore(store.subscribe, store.getSnapshot);
  return { ...reading, reload: store.reload };
}
