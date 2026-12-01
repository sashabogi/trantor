// #14590: the project's CI and release facts, moved out of the removed header band. The Code lens tab
// reads it for the failed-CI mark and the source control header reads it for the details line.
import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { PROJECT_FOLDERS_CHANGED } from "../projectsFolder";

export type CiStatus = {
  sha: string | null; tag: string | null;
  hasRemote: boolean; localCheckout: boolean; tagPublishedAt: string | null;
  ci: { state: "running" | "green" | "red" | null; failing?: string; url?: string } | null;
};

export const ciPollDelay = (value: CiStatus | null) => value?.ci?.state === "running" ? 60_000 : 300_000;

/** Polls the local ci_status command; a transient failure keeps the last good sample. */
export function useCiStatus(project: string): CiStatus | null {
  const [value, setValue] = useState<CiStatus | null>(null);
  const [revision, setRevision] = useState(0);
  const read = useCallback(async (): Promise<CiStatus> => JSON.parse(await invoke<string>("ci_status", { project })), [project]);
  useEffect(() => {
    const refresh = () => setRevision(v => v + 1);
    window.addEventListener(PROJECT_FOLDERS_CHANGED, refresh);
    return () => window.removeEventListener(PROJECT_FOLDERS_CHANGED, refresh);
  }, []);
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    let last: CiStatus | null = null;
    setValue(null);
    const load = async () => {
      try {
        const next = await read();
        if (active) { last = next; setValue(next); }
      } catch { /* retain the last successful sample during a transient outage */ }
      if (active) timer = setTimeout(load, ciPollDelay(last));
    };
    void load();
    return () => { active = false; clearTimeout(timer); };
  }, [read, revision]);
  return value;
}

export const ciFailed = (status: CiStatus | null) => !!status?.hasRemote && status.ci?.state === "red";
