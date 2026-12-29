import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

export type SwitchAgent = string;
export const agentName = (agent: string) => new Map([
  ["claude", "Claude"], ["codex", "Codex"], ["kimi", "Kimi"], ["gemini", "Gemini"], ["glm", "GLM"], ["deepseek", "DeepSeek"], ["openrouter", "OpenRouter"],
]).get(agent) ?? agent;
const validAgent = (agent: string) => /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/.test(agent);
export type SwitchSettings = { enabled: boolean; ask: boolean; models: Record<string, string> };
export const DEFAULT_SWITCH_SETTINGS: SwitchSettings = { enabled: true, ask: true, models: {} };
export type SwitchStage = { stage: string; ts: number; rollback: boolean };
export type SwitchRun = {
  id: string; project: string; agent: SwitchAgent; model: string; previousAgent: string;
  startedAt: number; finishedAt?: number; stages: SwitchStage[];
  result: { ok: boolean; rolledBack: boolean; reason: string; restoredAgent: string } | null;
};
/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type -- SAFETY: These are the JSON decode boundaries for disk-backed switch records and Rust preferences. Every field copied into a domain value is validated here; malformed records never reach the UI. */
export function object(value: unknown): value is Record<string, unknown> { return !!value && typeof value === "object" && !Array.isArray(value); }
export function parseSettings(value: unknown): SwitchSettings {
  if (!object(value) || typeof value.enabled !== "boolean" || typeof value.ask !== "boolean") throw new Error("Switch settings were not returned");
  const models: Record<string, string> = {};
  if (value.models !== undefined) {
    if (!object(value.models)) throw new Error("Invalid starting models");
    for (const [agent, model] of Object.entries(value.models)) {
      if (!validAgent(agent) || typeof model !== "string") throw new Error("Invalid starting model");
      Object.defineProperty(models, agent, { value: model, enumerable: true, writable: true, configurable: true });
    }
  }
  for (const agent of ["claude", "codex"]) {
    const legacy = value[agent];
    if (legacy !== undefined && typeof legacy !== "string") throw new Error("Invalid legacy starting model");
    if (!Object.prototype.hasOwnProperty.call(models, agent) && typeof legacy === "string") models[agent] = legacy;
  }
  return { enabled: value.enabled, ask: value.ask, models };
}
export function parseRuns(value: unknown, project: string): SwitchRun[] {
  if (!Array.isArray(value)) throw new Error("Switch history was not returned");
  return value.flatMap((r: unknown): SwitchRun[] => {
    if (!object(r) || r.project !== project || typeof r.id !== "string" || typeof r.agent !== "string" || !validAgent(r.agent)
      || typeof r.startedAt !== "number" || !Array.isArray(r.stages)) return [];
    const result = object(r.result) && typeof r.result.ok === "boolean" ? {
      ok: r.result.ok, rolledBack: r.result.rolledBack === true,
      reason: typeof r.result.reason === "string" ? r.result.reason : "",
      restoredAgent: typeof r.result.restoredAgent === "string" ? r.result.restoredAgent : "",
    } : null;
    return [{ id: r.id, project, agent: r.agent, model: typeof r.model === "string" ? r.model : "",
      previousAgent: typeof r.previousAgent === "string" ? r.previousAgent : "Previous agent",
      startedAt: r.startedAt, finishedAt: typeof r.finishedAt === "number" ? r.finishedAt : undefined, result,
      stages: r.stages.flatMap((s: unknown) => object(s) && typeof s.stage === "string" && typeof s.ts === "number"
        ? [{ stage: s.stage, ts: s.ts, rollback: s.rollback === true }] : []),
    }];
  });
}
/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type */
export function useSwitchSettings(project: string) {
  const [state, setState] = useState<{ project: string; settings: SwitchSettings } | null>(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    let alive = true;
    const read = () => { void invoke<unknown>("orchestrator_switch_settings", { project }).then(parseSettings)
      .then(settings => { if (alive) { setState({ project, settings }); setError(""); } })
      .catch(e => { if (alive) setError(String(e)); }); };
    read();
    window.addEventListener("switch-settings-changed", read);
    return () => { alive = false; window.removeEventListener("switch-settings-changed", read); };
  }, [project]);
  const save = async (settings: SwitchSettings) => {
    setSaving(true);
    try {
      const saved = parseSettings(await invoke<unknown>("orchestrator_switch_settings", { project, settings }));
      setState({ project, settings: saved }); setError("");
      window.dispatchEvent(new Event("switch-settings-changed"));
    } catch (e) { setError(String(e)); }
    finally { setSaving(false); }
  };
  return { settings: state?.project === project ? state.settings : null, error, saving, save };
}
type SwitchSnapshot = { runs: SwitchRun[]; error: string; starting: boolean };
const EMPTY_SWITCH: SwitchSnapshot = { runs: [], error: "", starting: false };
const stores = new Map<string, ReturnType<typeof switchStore>>();

function switchStore(project: string) {
  let snapshot = EMPTY_SWITCH;
  let requested: SwitchRun | null = null;
  let generation = 0;
  let pending: Promise<void> | null = null;
  let stop: (() => void) | undefined;
  const subscribers = new Set<() => void>();
  const publish = (next: SwitchSnapshot) => { snapshot = next; subscribers.forEach(fn => fn()); };
  const refresh = () => {
    if (pending) return pending;
    const epoch = generation;
    const job = invoke<unknown>("orchestrator_switch_records", { project }).then(value => {
      if (epoch !== generation) return;
      const records = parseRuns(value, project);
      if (requested && records.some(record => record.id === requested?.id)) requested = null;
      const runs = requested ? [requested, ...records] : records;
      publish({ ...snapshot, runs, error: "" });
    }).catch(error => {
      if (epoch === generation) publish({ ...snapshot, error: String(error) });
      throw error;
    }).finally(() => { if (pending === job) pending = null; });
    pending = job;
    return job;
  };
  const read = () => { void refresh().catch(() => {}); };
  return {
    snapshot: () => snapshot,
    refresh,
    starting: (starting: boolean) => publish({ ...snapshot, starting }),
    requested(run: SwitchRun) { requested = run; publish({ ...snapshot, runs: [run, ...snapshot.runs.filter(record => record.id !== run.id)] }); },
    subscribe(callback: () => void) {
      subscribers.add(callback);
      if (subscribers.size === 1) {
        read();
        const timer = setInterval(read, 1000);
        const off = listen<string>("orchestrator-switch-progress", event => { if (event.payload === project) read(); })
          .catch(() => () => {});
        stop = () => { clearInterval(timer); void off.then(unlisten => unlisten()).catch(() => {}); };
      }
      return () => {
        subscribers.delete(callback);
        if (!subscribers.size) {
          stop?.(); generation++; pending = null; requested = null; snapshot = EMPTY_SWITCH;
        }
      };
    },
  };
}

function storeFor(project: string) {
  let store = stores.get(project);
  if (!store) { store = switchStore(project); stores.set(project, store); }
  return store;
}

export function rememberSwitchRun(run: SwitchRun) { storeFor(run.project).requested(run); }

export function setSwitchStarting(project: string, starting: boolean) { storeFor(project).starting(starting); }

export function useSwitchRuns(project: string, enabled: boolean) {
  const store = useMemo(() => storeFor(project), [project]);
  const subscribe = useCallback((callback: () => void) => enabled ? store.subscribe(callback) : () => {}, [store, enabled]);
  const snapshot = useSyncExternalStore(subscribe, enabled ? store.snapshot : () => EMPTY_SWITCH);
  const run = snapshot.runs.find(record => !record.result) ?? snapshot.runs[0] ?? null;
  return { ...snapshot, run, switching: snapshot.starting || !!run && !run.result, refresh: store.refresh };
}
export type QueuedMessage = { id: string; runId: string; text: string };
const key = (project: string) => `trantor:switch-queue:${project}`;
/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof -- SAFETY: localStorage contains external JSON. This decoder validates all message fields before constructing QueuedMessage values. */
export function readQueue(project: string): QueuedMessage[] {
  const raw: unknown = JSON.parse(localStorage.getItem(key(project)) ?? "[]");
  if (!Array.isArray(raw)) throw new Error("Cannot read queued switch messages");
  return raw.flatMap((r: unknown) => object(r) && typeof r.id === "string" && typeof r.runId === "string" && typeof r.text === "string"
    ? [{ id: r.id, runId: r.runId, text: r.text }] : []);
}
/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof */
export function writeQueue(project: string, messages: QueuedMessage[]) {
  localStorage.setItem(key(project), JSON.stringify(messages));
  window.dispatchEvent(new Event("switch-queue-changed"));
}
export function mayDeliver(run: SwitchRun | null, agent: string | undefined, live: boolean): boolean {
  return !!run?.result?.ok && agent === run.agent && live;
}
