// #14731 (docs/CONTRACT-git-control.md): the per-mode landing policy — the model, the hub route
// /projects/:p/git-policy (card A) with a local seam until it lands, and the mode PUT on switch.
// An unknown or unreachable policy means the strictest view, never auto.
import { useEffect, useSyncExternalStore } from "react";
import type { HubClient } from "../../shared/api/client";
import type { Mode } from "./shell/shellMode";

export type PolicyRow = "land" | "push" | "integrate";
export type PolicyValue = "auto" | "review" | "click" | "refuse";
export type PolicyOverrides = Partial<Record<PolicyRow, Partial<Record<Mode, PolicyValue>>>>;

export const POLICY_ROWS: readonly { row: PolicyRow; label: string; why: string; values: readonly PolicyValue[] }[] = [
  { row: "land", label: "Land a seat's work in your checkout", why: "A merge, commit, checkout, reset, pull, stash or push of your branch by anyone but you.", values: ["auto", "review", "click"] },
  { row: "push", label: "Push the operator's branch", why: "Auto reads the autonomy push dial; your click is the only other way.", values: ["auto", "click"] },
  { row: "integrate", label: "trantor integrate's landing step", why: "The CLI's landing step follows the same rule as a seat landing.", values: ["auto", "review", "refuse"] },
];

export const POLICY_VALUE_LABEL: Record<PolicyValue, string> = { auto: "Auto", review: "Review-gated", click: "Your click", refuse: "Refuses" };

export const POLICY_DEFAULTS: Record<PolicyRow, Record<Mode, PolicyValue>> = {
  land: { orchestrator: "auto", mixed: "review", developer: "click" },
  push: { orchestrator: "auto", mixed: "click", developer: "click" },
  integrate: { orchestrator: "auto", mixed: "review", developer: "refuse" },
};

export const MODES: readonly Mode[] = ["orchestrator", "mixed", "developer"];

export const effectiveValue = (overrides: PolicyOverrides, row: PolicyRow, mode: Mode): PolicyValue =>
  overrides[row]?.[mode] ?? POLICY_DEFAULTS[row][mode];

export const isOverride = (overrides: PolicyOverrides, row: PolicyRow, mode: Mode): boolean =>
  overrides[row]?.[mode] !== undefined;

export type PolicySource = "hub" | "local" | "defaults";
export type GitPolicyState = { overrides: PolicyOverrides; source: PolicySource; revision: number };

const key = (project: string) => `trantor.v2.gitPolicy.${project}`;
const cache = new Map<string, GitPolicyState>();
const listeners = new Set<() => void>();
const emit = () => { for (const l of listeners) l(); };

const valueAllowed = (row: PolicyRow, value: unknown): value is PolicyValue =>
  typeof value === "string" && POLICY_ROWS.find(r => r.row === row)?.values.includes(value as PolicyValue) === true;

/** Reads the hub's answer; a malformed or partial answer counts as absent, never as a loosening. */
export function parsePolicyOverrides(raw: unknown): PolicyOverrides | null {
  if (typeof raw !== "object" || raw === null) return null;
  const overrides: PolicyOverrides = {};
  for (const { row } of POLICY_ROWS) {
    const cells = (raw as Record<string, unknown>)[row];
    if (typeof cells !== "object" || cells === null) continue;
    for (const mode of MODES) {
      const value = (cells as Record<string, unknown>)[mode];
      if (valueAllowed(row, value)) (overrides[row] ??= {})[mode] = value;
    }
  }
  return overrides;
}

function readLocal(project: string): GitPolicyState {
  try {
    const stored = localStorage.getItem(key(project));
    const overrides = stored ? parsePolicyOverrides(JSON.parse(stored)) : null;
    return { overrides: overrides ?? {}, source: stored ? "local" : "defaults", revision: 0 };
  } catch { return { overrides: {}, source: "defaults", revision: 0 }; }
}

function writeLocal(project: string, overrides: PolicyOverrides): void {
  try { localStorage.setItem(key(project), JSON.stringify(overrides)); } catch { /* storage blocked: session only */ }
}

function store(project: string, state: GitPolicyState): void {
  cache.set(project, state);
  emit();
}

const subscribe = (notify: () => void) => { listeners.add(notify); return () => { listeners.delete(notify); }; };
// getSnapshot must be referentially stable: every read lands in the cache before it is returned.
const snapshot = (project: string): GitPolicyState => {
  if (!cache.has(project)) cache.set(project, readLocal(project));
  return cache.get(project) ?? { overrides: {}, source: "defaults", revision: 0 };
};

/** The policy for one project, loaded once; writes and loads through this module re-render it. */
export function useGitPolicy(project: string, client?: Pick<HubClient, "gitPolicy">): GitPolicyState {
  const state = useSyncExternalStore(subscribe, () => snapshot(project));
  useEffect(() => {
    if (!client || !project || attempted.has(project)) return;
    attempted.add(project);
    let alive = true;
    void client.gitPolicy(project).then(raw => {
      if (!alive) return;
      const overrides = parsePolicyOverrides((raw as { overrides?: unknown } | null)?.overrides);
      if (overrides) store(project, { overrides, source: "hub", revision: readRevision(raw) });
    }).catch(() => {});
    return () => { alive = false; };
  }, [client, project]);
  return state;
}

const attempted = new Set<string>();

const readRevision = (raw: unknown): number =>
  typeof raw === "object" && raw !== null && typeof (raw as { revision?: unknown }).revision === "number"
    ? (raw as { revision: number }).revision : 0;

/** Settings' edit: PUT the whole override set, keep the local seam when the route is not there yet. */
export async function writeGitOverride(client: Pick<HubClient, "gitPolicyPut">, project: string, mode: Mode, row: PolicyRow, value: PolicyValue | null): Promise<PolicySource> {
  const current = snapshot(project);
  const next: PolicyOverrides = { ...current.overrides, [row]: { ...current.overrides[row] } };
  if (value === null) delete next[row]?.[mode];
  else next[row] = { ...next[row], [mode]: value };
  if (!next[row] || Object.keys(next[row]).length === 0) delete next[row];
  try {
    const raw = await client.gitPolicyPut(project, { overrides: next });
    const overrides = parsePolicyOverrides((raw as { overrides?: unknown } | null)?.overrides);
    store(project, { overrides: overrides ?? next, source: "hub", revision: readRevision(raw) });
    return "hub";
  } catch {
    writeLocal(project, next);
    store(project, { overrides: next, source: "local", revision: current.revision });
    return "local";
  }
}

/** The desktop PUTs the mode on every switch; a route that is not there yet stays a console note. */
export async function putGitPolicyMode(client: Pick<HubClient, "gitPolicyPut">, project: string, mode: Mode): Promise<boolean> {
  try {
    await client.gitPolicyPut(project, { mode });
    return true;
  } catch (e) {
    console.warn(`[trantor] git-policy mode PUT failed for ${project}:`, e instanceof Error ? e.message : String(e));
    return false;
  }
}
