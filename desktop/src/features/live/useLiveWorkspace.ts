import { publishProjectSign } from "./projectSign";
import { useDocumentVisible } from "./sight";
import { watchLiveSeen } from './seen';
import { useLivePreferences } from "./preferences";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { HubClient } from "../../shared/api/client";
import { createLiveApi, type LiveApi } from "./api";
import { record, textOf, type LiveWireEvent, type LiveItem } from "./model";
export type { SideArea } from "./sideArea";
import { readSideArea as read, takeLivePress, writeSideArea, watchSideArea, type SideArea } from "./sideArea";
export function useLiveWorkspace(client: HubClient, project: string, blocked: boolean, supplied?: LiveApi) {
  const api = useMemo(() => supplied ?? createLiveApi(client.baseUrl), [client.baseUrl, supplied]);
  const prefs = useLivePreferences(client, api);
  const visible = useDocumentVisible();
  const [held, setHeld] = useState(() => ({ project, area: read(project) }));
  if (held.project !== project) setHeld({ project, area: read(project) });
  const area = held.project === project ? held.area : read(project);
  const [data, setData] = useState<{ project: string; items: LiveItem[]; supported: boolean; error: string }>({ project, items: [], supported: false, error: "" });
  const guard = useRef({ blocked, visible, autoOpen: prefs.value.enabled && prefs.value.autoOpen }); guard.current = { blocked, visible, autoOpen: prefs.value.enabled && prefs.value.autoOpen };
  const change = useCallback((patch: Partial<SideArea>) => {
    const area = writeSideArea(project, patch);
    setHeld({ project, area });
  }, [project]);
  // Pressed for, Live comes before an open document; opened by itself it never does. `count` tells one press from the next.
  const [press, setPress] = useState<{ project: string; front: boolean; count: number; all: boolean }>({ project, front: false, count: 0, all: false });
  const toFront = useCallback((all = false) => setPress(held => ({ project, front: true, count: held.count + 1, all })), [project]);
  const toBack = useCallback(() => setPress(held => held.front || held.all ? { ...held, front: false, all: false } : held), []);
  const dismiss = useCallback((id: string) => change({ dismissed: [...read(project).dismissed.filter(i => i !== id), id].slice(-500) }), [change, project]);
  useEffect(() => watchSideArea(project, area => {
    setHeld({ project, area });
    if (!area.open || area.view !== "live") toBack();
  }), [project, toBack]);
  useEffect(() => watchLiveSeen(value => {
    if (value.base !== client.baseUrl || value.project !== project) return;
    setData(data => ({ ...data, items: data.items.map(item => item.id === value.id && (value.rev === undefined || value.rev === item.rev) ? { ...item, seen: true } : item) }));
  }), [client.baseUrl, project]);
  useEffect(() => {
    const reveal = (event: Event) => {
      if (!(event instanceof CustomEvent)) return;
      const detail = record(event.detail);
      if (event.detail !== project && textOf(detail.project) !== project) return;
      takeLivePress(project); change({ open: true, view: "live" }); toFront(detail.all === true);
    };
    const pending = takeLivePress(project);
    if (pending.pressed) toFront(pending.all);
    window.addEventListener("trantor:live-reveal", reveal);
    return () => window.removeEventListener("trantor:live-reveal", reveal);
  }, [project, change, toFront]);
  useEffect(() => {
    let alive = true, generation = 0;
    const entered = Date.now();
    const refresh = async (eventId?: string) => {
      const run = ++generation;
      try {
        const items = await api.list(project);
        if (!alive || run !== generation) return;
        setData({ project, items: items ?? [], supported: items !== null, error: "" });
        if (!items) return;
        publishProjectSign(client.baseUrl, project, items);
        const saved = read(project);
        const fresh = items.filter(i => i.state === "running" && !saved.seen.includes(i.id));
        const startsHere = fresh.some(i => i.id === eventId || i.startedAt >= entered);
        const shouldOpen = startsHere && guard.current.autoOpen && !guard.current.blocked && guard.current.visible;
        if (fresh.length) {
          const patch: Partial<SideArea> = { seen: [...saved.seen, ...fresh.map(i => i.id)].slice(-500) };
          if (shouldOpen) Object.assign(patch, { open: true, view: "live", placement: "side" });
          change(patch);
        }
      } catch (error) { if (alive && run === generation) setData(d => ({ ...d, project, error: String(error) })); }
    };
    if (!prefs.loaded || !prefs.supported) return;
    if (visible) void refresh();
    const off = client.streamEvents(event => {
      const e: LiveWireEvent = event;
      // SAFETY: stream events are wire input; only a string item ID is passed to the refresh.
      if (e.type === "live.updated" && e.project === project && guard.current.visible) void refresh(textOf(e.id) || undefined);
    });
    return () => { alive = false; off(); };
  }, [api, client, project, change, visible, prefs.loaded, prefs.supported]);
  return { api, area, change, dismiss, visible, items: data.project === project ? data.items : [], supported: prefs.supported && data.project === project && data.supported, error: data.project === project ? data.error : "", front: press.front && press.project === project, presses: press.count, allPress: press.project === project && press.all ? press.count : 0, toBack, open: (selected?: string) => { change({ open: true, view: "live", selected }); toFront(false); }, close: () => change({ open: false }) };
}
