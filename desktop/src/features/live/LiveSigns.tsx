import { watchProjectSign } from "./projectSign";
import { pressLive, writeSideArea } from "./sideArea";
import { useLivePreferences } from "./preferences";
import { useEffect, useMemo, useState } from "react";
import type { HubClient } from "../../shared/api/client";
import { createLiveApi } from "./api";
import { parseSigns, type LiveWireEvent, type LiveSigns } from "./model";
import { useDocumentVisible } from "./sight";
export type { LiveSigns } from "./model";
export const LIVE_REVEAL = "trantor:live-reveal";
export function revealLive(project: string, selected?: string, all = false) {
  writeSideArea(project, { open: true, view: "live", selected });
  pressLive(project, all);
  window.dispatchEvent(new CustomEvent(LIVE_REVEAL, { detail: { project, all } }));
}
export function useLiveSigns(client?: HubClient) {
  const [known, setKnown] = useState<{ base: string; rows: LiveSigns }>({ base: "", rows: {} });
  const [signs, setSigns] = useState<LiveSigns>({});
  const prefs = useLivePreferences(client);
  const visible = useDocumentVisible();
  const api = useMemo(() => client ? createLiveApi(client.baseUrl) : null, [client]);
  useEffect(() => watchProjectSign(value => {
    if (value.base !== client?.baseUrl) return;
    setKnown(held => {
      const previous = held.base === value.base ? held.rows : {};
      const rows = { ...previous };
      if (value.state) rows[value.project] = value.state; else delete rows[value.project];
      return { base: value.base, rows };
    });
  }), [client]);
  useEffect(() => {
    setSigns({});
    if (!client || !api || !visible || !prefs.loaded || !prefs.supported) return;
    let alive = true, generation = 0;
    const read = async () => {
      const run = ++generation;
      try {
        const value = await api.all();
        if (!alive || run !== generation) return;
        setSigns(parseSigns(value));
      } catch { /* Retain the last known signs until the connection returns. */ }
    };
    void read();
    const off = client.streamEvents(event => {
      if (event.type !== "live.updated") return;
      const row: LiveWireEvent = event;
      if (row.project && (row.state === "running" || row.state === "done" || row.state === "stopped")) {
        const project = row.project, state = row.state;
        setKnown(held => ({ base: client.baseUrl, rows: { ...held.rows, [project]: state } }));
      }
      // SAFETY: live.updated is wire input; a stopped sign needs a project name.
      if (row.project && row.state === "stopped") setSigns(current => ({ ...current, [String(row.project)]: "stopped" }));
      else void read();
    });
    return () => { alive = false; off(); };
  }, [api, client, visible, prefs.loaded, prefs.supported]);
  if (!prefs.supported) return {};
  const previous = known.base === client?.baseUrl ? known.rows : {};
  return { ...signs, ...previous };
}
