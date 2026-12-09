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

export async function prStatus(project: string, agent: GitScopeArg): Promise<PrStatus> {
  return JSON.parse(await invoke<string>("gh_pr_status", { project, ...scopeArgs(agent) }));
}

export async function prCreate(project: string, agent: GitScopeArg, title: string, body?: string): Promise<PullRequest> {
  return JSON.parse(await invoke<string>("gh_pr_create", { project, ...scopeArgs(agent), title, body: body ?? null }));
}

export async function prCheckLog(project: string, agent: GitScopeArg, databaseId: number): Promise<CheckLog> {
  return JSON.parse(await invoke<string>("gh_pr_check_log", { project, ...scopeArgs(agent), databaseId }));
}
