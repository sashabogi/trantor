// #14731: the pull-request bridge to the native gh commands, logged like every other git call.
import { loggedInvoke as invoke } from "../../ui/BottomPanel/gitLog";
import type { GitScopeArg } from "./scopeGitApi";

function scopeArgs(agent: GitScopeArg): { agent: string } | { scope: "project" } {
  return agent ? { agent } : { scope: "project" };
}

export type PrCheck = {
  name: string;
  /** running | green | red, or null when gh reports neither. */
  state: "running" | "green" | "red" | null;
  url: string | null;
  databaseId: number | null;
};

export type PullRequest = { number: number; title: string; state: string; isDraft: boolean; url: string };

export type PrStatus = {
  branch: string | null;
  repo: string | null;
  pr: PullRequest | null;
  checks: PrCheck[];
  hasRemote: boolean;
  ghMissing: boolean;
  ghError: string | null;
};

export type CheckLog = { log: string; truncated: boolean };

const prCache = new Map<string, PullRequest | null>();
const cacheKey = (project: string, agent: GitScopeArg) => `${project}\u0000${agent || "__orchestrator__"}`;

export function cachedPr(project: string, agent: GitScopeArg): PullRequest | null {
  return prCache.get(cacheKey(project, agent)) ?? null;
}

export function clearPrCache(): void {
  prCache.clear();
}

export async function prStatus(project: string, agent: GitScopeArg): Promise<PrStatus> {
  const parsed: PrStatus = JSON.parse(await invoke<string>("gh_pr_status", { project, ...scopeArgs(agent) }));
  prCache.set(cacheKey(project, agent), parsed?.pr ?? null);
  return parsed;
}

export async function prCreate(project: string, agent: GitScopeArg, title: string, body?: string): Promise<PullRequest> {
  const created: PullRequest = JSON.parse(await invoke<string>("gh_pr_create", { project, ...scopeArgs(agent), title, body: body ?? null }));
  prCache.set(cacheKey(project, agent), created);
  return created;
}

export async function prCheckLog(project: string, agent: GitScopeArg, databaseId: number): Promise<CheckLog> {
  return JSON.parse(await invoke<string>("gh_pr_check_log", { project, ...scopeArgs(agent), databaseId }));
}
