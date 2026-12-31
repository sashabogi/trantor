import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { configGet, configSet } from "../../shared/api/config";
import type { HubClient } from "../../shared/api/client";
import { createLiveApi, type LiveApi, type HubLiveSettings } from "./api";
import { stringsOf } from "./model";
import { DEFAULT_LIVE_PREFERENCES, type LivePreferences } from "./LiveSettings";
const changed = "trantor:live-settings";
export const RETRY_MS = 5_000;
export function useLivePreferences(client?: HubClient, supplied?: LiveApi) {
  const api = useMemo(() => supplied ?? (client ? createLiveApi(client.baseUrl) : null), [client, supplied]);
  const [state, setState] = useState({ api, value: DEFAULT_LIVE_PREFERENCES, error: "", loaded: false, supported: false, autoPutAwaySupported: false, canManage: false });
  useEffect(() => {
    let alive = true, generation = 0, again: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      clearTimeout(again);
      if (!api || document.visibilityState === "hidden") return;
      const run = ++generation;
      try {
        // Only the hub decides whether there is Live. A CLI that doesn't know live.open yet means the default.
        const [hub, open, canManage] = await Promise.all([api.settings(), configGet("live.open").catch(() => null), api.canManage().catch(() => false)]);
        if (alive && run === generation) setState({ api, value: hub ? { ...hub, keepDays: hub.keepDays || null, autoOpen: open?.value !== "sign", autoPutAway: hub.autoPutAway ?? true } : DEFAULT_LIVE_PREFERENCES, loaded: true, error: "", supported: hub !== null, autoPutAwaySupported: hub?.autoPutAway !== undefined, canManage });
      } catch {
        if (!alive || run !== generation) return;
        // What was read before stays: one lost answer must not take Live away.
        setState(s => s.api === api && s.loaded && s.error ? s : { ...s, api, loaded: true, supported: s.api === api && s.supported, error: "Live settings could not be read." });
        again = setTimeout(() => { void read(); }, RETRY_MS);
      }
    };
    const refresh = () => { void read(); };
    refresh(); window.addEventListener(changed, refresh); document.addEventListener("visibilitychange", refresh);
    const off = client?.streamEvents(e => { if (e.type === "live.settings") refresh(); });
    return () => { alive = false; clearTimeout(again); off?.(); window.removeEventListener(changed, refresh); document.removeEventListener("visibilitychange", refresh); };
  }, [api, client]);
  const save = async (next: LivePreferences) => {
    if (!api || state.api !== api || !state.supported) throw new Error("Live is unavailable on this hub.");
    const patch: Partial<HubLiveSettings> = {};
    if (next.enabled !== state.value.enabled) patch.enabled = next.enabled;
    if (next.phone !== state.value.phone) patch.phone = next.phone;
    if (next.keepDays !== state.value.keepDays) patch.keepDays = next.keepDays ?? 0;
    if (state.autoPutAwaySupported && next.autoPutAway !== state.value.autoPutAway) patch.autoPutAway = next.autoPutAway;
    try {
      if (Object.keys(patch).length) {
        if (!state.canManage) throw new Error("Only the hub owner can change these settings.");
        await api.settings(patch);
      }
      if (next.autoOpen !== state.value.autoOpen) await configSet("live.open", next.autoOpen ? "self" : "sign");
    } finally { window.dispatchEvent(new Event(changed)); }
  };
  return { ...state, loaded: state.api === api && state.loaded, supported: state.api === api && state.supported, autoPutAwaySupported: state.api === api && state.autoPutAwaySupported, save };
}

const FOLDED_KEY = "trantor.live.folded", foldedChanged = "trantor:live-folded";
function storedFolds() { try { return localStorage.getItem(FOLDED_KEY) ?? "[]"; } catch { return "[]"; } }
function parseFolds(value: string) { try { return stringsOf(JSON.parse(value)); } catch { return []; } }
function watchFolds(notify: () => void) {
  window.addEventListener(foldedChanged, notify); window.addEventListener("storage", notify);
  return () => { window.removeEventListener(foldedChanged, notify); window.removeEventListener("storage", notify); };
}
/** The projects this machine keeps folded in the eye's list. */
export const useFoldedProjects = () => parseFolds(useSyncExternalStore(watchFolds, storedFolds, () => "[]"));
export function foldProject(project: string, folded: boolean) {
  const others = parseFolds(storedFolds()).filter(name => name !== project);
  try { localStorage.setItem(FOLDED_KEY, JSON.stringify(folded ? [...others, project] : others)); } catch { /* Without storage the list stays as it is. */ }
  window.dispatchEvent(new Event(foldedChanged));
}
