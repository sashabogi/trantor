import { useEffect, useState } from "react";
import type { HubClient } from "../../shared/api/client";
import { needsYouApi, type NeedsYouView } from "../../shared/api/needsYou";

type Reading = { view: NeedsYouView | null; loaded: boolean; loading: boolean; error: string };
const INITIAL: Reading = { view: null, loaded: false, loading: true, error: "" };
type Entry = { reading: Reading; listeners: Set<(r: Reading) => void>; stop: () => void; reload: () => Promise<void> };
const entries = new WeakMap<HubClient, Entry>();

function start(client: HubClient): Entry {
  const entry: Entry = { reading: INITIAL, listeners: new Set(), stop: () => {}, reload: async () => {} };
  let alive = true, request = 0, applied = 0;
  let off: (() => void) | undefined;
  const publish = (reading: Reading) => { entry.reading = reading; for (const listener of entry.listeners) listener(reading); };
  entry.reload = async () => {
    const revision = ++request;
    publish({ ...entry.reading, loading: true });
    try {
      const view = await needsYouApi(client).read();
      if (!alive || revision <= applied) return;
      applied = revision;
      if (view && !off) off = client.streamEvents(event => { if (event.type === "needs-you.changed") void entry.reload(); });
      if (!view && off) { off(); off = undefined; }
      publish({ view, loaded: true, loading: false, error: "" });
    } catch (error) {
      if (!alive || revision <= applied) return;
      applied = revision; publish({ ...entry.reading, loading: false, error: error instanceof Error ? error.message : String(error) });
    }
  };
  const timer = setInterval(() => void entry.reload(), 30_000);
  entry.stop = () => { alive = false; clearInterval(timer); off?.(); };
  entries.set(client, entry);
  void entry.reload();
  return entry;
}

export function refreshNeedsYou(client: HubClient): Promise<void> {
  return entries.get(client)?.reload() ?? Promise.resolve();
}

/** One subscription and snapshot per hub client, shared by the Inbox and all attention badges. */
export function useNeedsYou(client: HubClient) {
  const [reading, setReading] = useState(INITIAL);
  useEffect(() => {
    const entry = entries.get(client) ?? start(client);
    entry.listeners.add(setReading); setReading(entry.reading);
    return () => {
      entry.listeners.delete(setReading);
      if (!entry.listeners.size) { entry.stop(); entries.delete(client); }
    };
  }, [client]);
  return { ...reading, reload: () => refreshNeedsYou(client) };
}
