// The hub the active project is pinned to. Until Rust has answered, screens get a client that sends
// nothing: reading 127.0.0.1 meanwhile put that hub's refusal in the bar on a Mac whose hub is
// elsewhere (#16514).
import { useCallback, useEffect, useMemo, useState } from "react";
import { HubClient, hubForProject } from "../../shared/api/client";
import { onAppFront } from "./appFront";

export const HUB_RECHECK_MS = 45_000;
export const HUB_RETRY_MS = 2_000;

class WaitingHubClient extends HubClient {
  constructor() { super("", () => Promise.reject(new Error("Still finding this project's hub."))); }
  override streamEvents() { return () => {}; }
  override streamWorktreeStatuses() { return () => {}; }
}
const waiting = new WaitingHubClient();

export function useProjectHub(active: string) {
  const [route, setRoute] = useState<{ project: string; hub: string } | null>(null);
  const hub = route?.project === active ? route.hub : "";
  const setHub = useCallback((project: string, next: string) => {
    if (!next) return;
    setRoute(prev => (prev?.project === project && prev.hub === next ? prev : { project, hub: next }));
  }, []);
  // The pin can change while the app runs, so one answer is never kept for good.
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      clearTimeout(timer);
      const found = await hubForProject(active).catch(() => "");
      if (!alive) return;
      setHub(active, found);
      clearTimeout(timer);
      timer = setTimeout(() => void read(), found ? HUB_RECHECK_MS : HUB_RETRY_MS);
    };
    void read();
    const stop = onAppFront(() => void read());
    return () => { alive = false; clearTimeout(timer); stop(); };
  }, [active, setHub]);
  const client = useMemo(() => (hub ? new HubClient(hub) : waiting), [hub]);
  return { hub, client, setHub };
}
