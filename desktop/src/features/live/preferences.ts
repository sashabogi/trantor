import { useEffect, useMemo, useState } from "react";
import { configGet, configSet } from "../../shared/api/config";
import type { HubClient } from "../../shared/api/client";
import { createLiveApi, type LiveApi, type HubLiveSettings } from "./api";
import { DEFAULT_LIVE_PREFERENCES, type LivePreferences } from "./LiveSettings";
const changed = "trantor:live-settings";
export function useLivePreferences(client?: HubClient, supplied?: LiveApi) {
  const api = useMemo(() => supplied ?? (client ? createLiveApi(client.baseUrl) : null), [client, supplied]);
  const [state, setState] = useState({ api, value: DEFAULT_LIVE_PREFERENCES, error: "", loaded: false, supported: false, canManage: false });
  useEffect(() => {
    let alive = true, generation = 0;
    const read = async () => {
      if (!api || document.visibilityState === "hidden") return;
      const run = ++generation;
      try {
        const [hub, open, canManage] = await Promise.all([api.settings(), configGet("live.open"), api.canManage()]);
        if (alive && run === generation) setState({ api, value: hub ? { ...hub, keepDays: hub.keepDays || null, autoOpen: open.value !== "sign" } : DEFAULT_LIVE_PREFERENCES, loaded: true, error: "", supported: hub !== null, canManage });
      } catch { if (alive && run === generation) setState(s => ({ ...s, api, loaded: true, supported: false, error: "Live settings could not be read." })); }
    };
    const refresh = () => { void read(); };
    refresh(); window.addEventListener(changed, refresh); document.addEventListener("visibilitychange", refresh);
    const off = client?.streamEvents(e => { if (e.type === "live.settings") refresh(); });
    return () => { alive = false; off?.(); window.removeEventListener(changed, refresh); document.removeEventListener("visibilitychange", refresh); };
  }, [api, client]);
  const save = async (next: LivePreferences) => {
    if (!api || state.api !== api || !state.supported) throw new Error("Live is unavailable on this hub.");
    const patch: Partial<HubLiveSettings> = {};
    if (next.enabled !== state.value.enabled) patch.enabled = next.enabled;
    if (next.phone !== state.value.phone) patch.phone = next.phone;
    if (next.keepDays !== state.value.keepDays) patch.keepDays = next.keepDays ?? 0;
    try {
      if (Object.keys(patch).length) {
        if (!state.canManage) throw new Error("Only the hub owner can change these settings.");
        await api.settings(patch);
      }
      if (next.autoOpen !== state.value.autoOpen) await configSet("live.open", next.autoOpen ? "self" : "sign");
    } finally { window.dispatchEvent(new Event(changed)); }
  };
  return { ...state, loaded: state.api === api && state.loaded, supported: state.api === api && state.supported, save };
}
