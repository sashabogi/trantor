// Per-mode git landing policy.
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useEffect, useSyncExternalStore } from "react";
import type { GitPolicyOverrides, HubClient, JsonValue } from "../shared/api/client";
import type { Mode } from "./shell/shellMode";

export type PolicyRow = "land" | "push" | "integrate";
export type PolicyValue = "auto" | "review" | "click" | "autonomy";
export type PolicyOverrides = GitPolicyOverrides;
export type EffectivePolicy = Record<PolicyRow, PolicyValue>;

export const POLICY_ROWS: readonly { row: PolicyRow; label: string; why: string; values: readonly PolicyValue[] }[] = [
  { row: "land", label: "Land a seat's work in your checkout", why: "A merge, commit, checkout, reset, pull, stash or push of your branch by anyone but you.", values: ["auto", "review", "click"] },
  { row: "push", label: "Push the operator's branch", why: "Autonomy reads the existing push dial; Your click makes every push explicit.", values: ["autonomy", "click"] },
  { row: "integrate", label: "trantor integrate's landing step", why: "The CLI's landing step follows this rule independently of the Land setting.", values: ["auto", "review", "click"] },
];

export const POLICY_VALUE_LABEL = { auto: "Auto", review: "Review-gated", click: "Your click", autonomy: "Autonomy" } satisfies Record<PolicyValue, string>;
export const POLICY_DEFAULTS = {
  orchestrator: { land: "auto", integrate: "auto", push: "autonomy" },
  mixed: { land: "review", integrate: "review", push: "click" },
  developer: { land: "click", integrate: "click", push: "click" },
} satisfies Record<Mode, EffectivePolicy>;
export const MODES: readonly Mode[] = ["orchestrator", "mixed", "developer"];
export type PolicySource = "hub" | "defaults";
export type GitPolicyState = {
  mode: Mode;
  overrides: PolicyOverrides;
  effective: EffectivePolicy;
  source: PolicySource;
  revision: number;
};

export const STRICT_POLICY: GitPolicyState = {
  mode: "developer", overrides: {}, effective: { ...POLICY_DEFAULTS.developer }, source: "defaults", revision: 0,
};

/** #17722: revision 0 is a project nobody set. The hub guards its git as Developer, which is not a choice of layout. */
export const modeWasChosen = (state: Pick<GitPolicyState, "source" | "revision">): boolean => state.source === "hub" && state.revision > 0;

export const isOverride = (overrides: PolicyOverrides, row: PolicyRow, mode: Mode): boolean =>
  overrides[mode]?.[row] !== undefined;

export function effectivePolicy(state: Pick<GitPolicyState, "overrides" | "source"> & { revision?: number }, mode: Mode) {
  // The mode on screen can differ from what the hub enforces until someone picks one; show what is enforced.
  if (state.source === "defaults" || state.revision === 0) return { ...POLICY_DEFAULTS.developer };
  return { ...POLICY_DEFAULTS[mode], ...state.overrides[mode] };
}

type JsonObject = { [key: string]: JsonValue };
const isJsonObject = (value: JsonValue | undefined): value is JsonObject => value instanceof Object && !Array.isArray(value);
const isJsonNumber = (value: JsonValue | undefined): value is number => Number.isFinite(value);
type PolicyCells = NonNullable<PolicyOverrides[Mode]>;
const setPolicyValue = (cells: PolicyCells, row: PolicyRow, value: PolicyValue) => {
  if (row === "land" && value !== "autonomy") cells.land = value;
  else if (row === "integrate" && value !== "autonomy") cells.integrate = value;
  else if (row === "push" && (value === "autonomy" || value === "click")) cells.push = value;
};

export function parsePolicyOverrides(raw: JsonValue): PolicyOverrides | null {
  if (!isJsonObject(raw)) return null;
  const overrides: PolicyOverrides = {};
  for (const [name, cells] of Object.entries(raw)) {
    const mode = MODES.find(candidate => candidate === name);
    if (!mode || !isJsonObject(cells)) return null;
    for (const [rowName, rawValue] of Object.entries(cells)) {
      const policyRow = POLICY_ROWS.find(candidate => candidate.row === rowName);
      const value = policyRow?.values.find(candidate => candidate === rawValue);
      if (!policyRow || !value) return null;
      setPolicyValue(overrides[mode] ??= {}, policyRow.row, value);
    }
  }
  return overrides;
}

export function parseGitPolicy(raw: JsonValue): GitPolicyState | null {
  if (!isJsonObject(raw)) return null;
  const mode = MODES.find(candidate => candidate === raw.mode);
  if (!mode || !isJsonNumber(raw.revision) || !Number.isInteger(raw.revision) || raw.revision < 0) return null;
  const overrides = parsePolicyOverrides(raw.overrides);
  if (!overrides || !isJsonObject(raw.effective)) return null;
  const answer = raw.effective;
  const effective = { ...POLICY_DEFAULTS[mode], ...overrides[mode] };
  if (POLICY_ROWS.some(({ row }) => answer[row] !== effective[row])) return null;
  return { mode, overrides, effective, source: "hub", revision: raw.revision };
}

type Client = Pick<HubClient, "gitPolicy" | "gitPolicyPut">;
const refreshListeners = new Set<(project: string) => void>();
/** A refusal may be the first sign that another client changed the policy. */
export function refreshGitPolicy(project: string) {
  for (const refresh of refreshListeners) refresh(project);
}
const cache = new Map<string, GitPolicyState>();
const listeners = new Set<() => void>();
const emit = () => { for (const listener of listeners) listener(); };
const store = (project: string, state: GitPolicyState) => {
  const current = cache.get(project);
  if (current?.source === "hub" && state.source === "hub" && current.revision > state.revision) return;
  cache.set(project, state);
  emit();
};
const subscribe = (notify: () => void) => { listeners.add(notify); return () => { listeners.delete(notify); }; };
const snapshot = (project: string): GitPolicyState => {
  if (!cache.has(project)) cache.set(project, STRICT_POLICY);
  return cache.get(project) ?? STRICT_POLICY;
};

async function read(client: Client, project: string): Promise<GitPolicyState> {
  const state = parseGitPolicy(await client.gitPolicy(project));
  if (!state) throw new Error("The hub returned an invalid git policy; Developer defaults remain in effect.");
  return state;
}

async function write(client: Client, project: string, mode: Mode, overrides: PolicyOverrides, revision: number): Promise<GitPolicyState> {
  const raw = await client.gitPolicyPut(project, { mode, overrides, revision });
  const state = parseGitPolicy(raw);
  if (!state) throw new Error("The hub returned an invalid git policy after the write.");
  store(project, state);
  return state;
}

export function useGitPolicy(project: string, client?: Client): GitPolicyState {
  const state = useSyncExternalStore(subscribe, () => snapshot(project));
  useEffect(() => {
    if (!client || !project) return;
    let alive = true;
    const refresh = () => {
      if (!alive) return;
      void read(client, project)
        .then(next => { if (alive) store(project, next); })
        .catch(() => { /* Keep the last confirmed policy; initial reads use strict defaults. */ });
    };
    const refused = (target: string) => { if (target === project) refresh(); };
    let stopFocus: (() => void) | undefined;
    try {
      void getCurrentWindow().onFocusChanged(({ payload }) => { if (payload) refresh(); })
        .then(stop => { if (alive) stopFocus = stop; else stop(); }).catch(() => {});
    } catch { /* Browser preview has no native window. */ }
    refresh();
    const interval = window.setInterval(refresh, 60_000);
    window.addEventListener("focus", refresh);
    refreshListeners.add(refused);
    return () => {
      alive = false;
      stopFocus?.();
      window.clearInterval(interval);
      window.removeEventListener("focus", refresh);
      refreshListeners.delete(refused);
    };
  }, [client, project]);
  return state;
}

export async function writeGitOverride(client: Client, project: string, mode: Mode, row: PolicyRow, value: PolicyValue | null): Promise<PolicySource> {
  const current = await read(client, project);
  const cells = { ...current.overrides[mode] };
  if (value === null) delete cells[row];
  else setPolicyValue(cells, row, value);
  const overrides = { ...current.overrides };
  if (Object.keys(cells).length) overrides[mode] = cells;
  else delete overrides[mode];
  await write(client, project, current.mode, overrides, current.revision);
  return "hub";
}

export async function putGitPolicyMode(client: Client, project: string, mode: Mode): Promise<boolean> {
  try {
    const current = await read(client, project);
    store(project, current);
    await write(client, project, mode, current.overrides, current.revision);
    return true;
  } catch (e) {
    console.warn(`[trantor] git-policy mode PUT failed for ${project}:`, e instanceof Error ? e.message : String(e));
    return false;
  }
}
