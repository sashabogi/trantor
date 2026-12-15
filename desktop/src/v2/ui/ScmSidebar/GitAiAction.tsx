import { useState } from "react";
import type { HubClient, Peer } from "../../../shared/api/client";
import { readFile } from "../../../features/code/fileApi";
import type { GitOperation, GitScopeArg } from "../../screens/Code/scopeGitApi";
import { Button } from "../Button";
import { isHostSession, seatLabel } from "../identity";
import { useOwnMachineId } from "../useMachineId";

export const GIT_AI_ORCHESTRATOR = "orchestrator";
export const GIT_AI_STORAGE_PREFIX = "trantor.v2.scm.ai";

export type GitAiClient = Pick<HubClient, "peers" | "send">;
export type GitAiPreferences = { enabled: boolean; target: string };

export function readGitAiPreferences(project: string): GitAiPreferences {
  try {
    // SAFETY: persisted data is untrusted; both fields are checked against their domain values below.
    const saved = JSON.parse(localStorage.getItem(`${GIT_AI_STORAGE_PREFIX}.${project}`) ?? "null") as Partial<GitAiPreferences> | null;
    return { enabled: saved?.enabled !== false, target: String(saved?.target) === saved?.target && saved.target ? saved.target : GIT_AI_ORCHESTRATOR };
  } catch {
    return { enabled: true, target: GIT_AI_ORCHESTRATOR };
  }
}

export function writeGitAiPreferences(project: string, preferences: GitAiPreferences): boolean {
  try {
    localStorage.setItem(`${GIT_AI_STORAGE_PREFIX}.${project}`, JSON.stringify(preferences));
    return localStorage.getItem(`${GIT_AI_STORAGE_PREFIX}.${project}`) === JSON.stringify(preferences);
  } catch {
    return false;
  }
}

export function gitAiPeers(peers: Peer[], project: string): Peer[] {
  return peers.filter(peer => peer.kind !== "tool" && (peer.project === project || peer.session.endsWith(`:${project}`)));
}

export function resolveGitAiTarget(peers: Peer[], project: string, target: string, machine?: string): string | null {
  const candidates = gitAiPeers(peers, project);
  if (target === GIT_AI_ORCHESTRATOR) return candidates.find(peer => isHostSession(peer.session, machine))?.session ?? null;
  return candidates.some(peer => peer.session === target) ? target : null;
}

export function composeCommitFixPrompt({ message, output, stagedFiles, scope }: {
  message: string; output: string; stagedFiles: string[]; scope: GitScopeArg;
}): string {
  return [
    "A commit run from Trantor failed. Fix the reported commit or pre-commit hook failure in this checkout so I can retry the same commit.",
    `Checkout: ${scope ?? "project checkout"}`,
    `Failing command: git commit -q -m ${JSON.stringify(message)}`,
    "Staged files:",
    ...stagedFiles.map(path => `- ${path}`),
    "Hook output:",
    "```text",
    output,
    "```",
    "Change only what is needed to fix the failure. Do not bypass the hook, commit, push, or stage unrelated files. Report what you changed and any verification you ran.",
  ].join("\n");
}

function rawConflictHunks(text: string): string[] {
  const lines = text.split("\n");
  const hunks: string[] = [];
  let start = -1;
  lines.forEach((line, index) => {
    if (start < 0 && /^<{7}(?: |$)/.test(line)) start = index;
    else if (start >= 0 && /^>{7}(?: |$)/.test(line)) {
      hunks.push(lines.slice(start, index + 1).join("\n"));
      start = -1;
    }
  });
  return hunks;
}

export async function composeConflictResolutionPrompt({ project, scope, operation, paths }: {
  project: string; scope: GitScopeArg; operation: Extract<GitOperation["operation"], "merge" | "rebase">; paths: string[];
}): Promise<string> {
  const sections = await Promise.all(paths.map(async path => {
    const body = await readFile(project, path, scope ?? undefined);
    const hunks = rawConflictHunks(body.text);
    const text = hunks.length ? hunks.join("\n\n") : "No textual conflict markers (for example, a delete/edit conflict); inspect the index stages.";
    return `### ${path}\n${body.truncated ? "The file exceeded the read cap; the available conflict hunks follow.\n" : ""}\`\`\`text\n${text}\n\`\`\``;
  }));
  return [
    `A ${operation} is paused on conflicts in Trantor. Resolve every conflict in this checkout, preserving the intent of both sides.`,
    `Checkout: ${scope ?? "project checkout"}`,
    "Conflicted files and their conflict hunks follow. Resolve and stage each resolved file, but do not continue or abort the operation, commit, push, or change unrelated files. Report your choices and verification.",
    ...sections,
  ].join("\n\n");
}

export function GitAiAction({ client, project, label, prompt, className = "" }: {
  client?: GitAiClient; project: string; label: string; prompt: () => string | Promise<string>; className?: string;
}) {
  const [preferences] = useState(() => readGitAiPreferences(project));
  const [busy, setBusy] = useState(false);
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const machine = useOwnMachineId();
  if (!client || !preferences.enabled) return null;
  const send = async () => {
    setBusy(true); setError(null); setSentTo(null);
    try {
      const [body, peers] = await Promise.all([prompt(), client.peers()]);
      const target = resolveGitAiTarget(peers, project, preferences.target, machine);
      if (!target) throw new Error(preferences.target === GIT_AI_ORCHESTRATOR ? "No orchestrator for this project is available. Choose a seat in Source Control settings." : "The chosen seat is unavailable. Choose another recipient in Source Control settings.");
      const result = await client.send(target, body, project);
      if (!result.ok) throw new Error("The agent did not accept the task.");
      setSentTo(target);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };
  return <span className={`inline-flex flex-wrap items-center gap-2 ${className}`}>
    <Button size="sm" busy={busy} busyLabel="Sending…" onClick={() => { void send(); }}>{label}</Button>
    {sentTo && <span role="status">Sent to {seatLabel(sentTo, machine)}.</span>}
    {error && <span role="alert" className="text-[var(--v2-bad)]">{error}</span>}
  </span>;
}
