import { useEffect, useReducer } from "react";
import { listen } from "@tauri-apps/api/event";
import { HubClient, hubForProject } from "./api/client";
import { chooseProjectLogo, findProjectLogo, ProjectLogoUnavailableError, type ProjectLogo } from "./api/projectLogo";
import { savedPicture, savePicture, samePicture } from "./logoPicture";
import { monogram } from "../v2/ui/identity";

const CACHE = new Map<string, ProjectLogo | null>();
const INFLIGHT = new Map<string, Promise<void>>();
const VISIBLE = new Map<string, number>();
const LISTENERS = new Set<() => void>();
const VERSIONS = new Map<string, number>();
const SCANNING = new Set<string>();
const LOCAL = new Map<string, ProjectLogo | null>();
const SEARCHED = new Set<string>();
const UNAVAILABLE = new Set<string>();
let diskQueue: Promise<unknown> = Promise.resolve();
function discover(project: string) {
  SEARCHED.add(project);
  const result = diskQueue.then(() => findProjectLogo(project)).catch(() => null).then(logo => {
    LOCAL.set(project, logo); return logo;
  });
  diskQueue = result;
  return result;
}
let stopEvents: (() => void) | undefined;
let eventGeneration = 0;
const notify = () => { for (const fn of LISTENERS) fn(); };
function publish(project: string, logo: ProjectLogo | null) {
  CACHE.set(project, logo); savePicture(project, logo); notify();
}
const clientFor = async (project: string) => new HubClient(await hubForProject(project));

async function load(project: string, mode: "initial" | "hub" | "disk" = "hub"): Promise<void> {
  const pending = INFLIGHT.get(project);
  if (pending) return mode === "disk" && !SCANNING.has(project)
    ? pending.then(() => load(project, "disk")) : pending;
  const search = mode === "disk" || (mode === "initial" && !SEARCHED.has(project));
  if (search) { SEARCHED.add(project); SCANNING.add(project); }
  const version = VERSIONS.get(project) || 0;
  const work = (async () => {
    const client = await clientFor(project).catch(() => null);
    const remote = await client?.logos.get(project, CACHE.get(project)).then(logo => {
      UNAVAILABLE.delete(project); return logo;
    }).catch(error => {
      if (error instanceof ProjectLogoUnavailableError) UNAVAILABLE.add(project);
      return undefined;
    });
    if (remote === undefined && CACHE.get(project)?.mode === "chosen") return;
    if (remote && (VERSIONS.get(project) || 0) === version) publish(project, remote);
    let result = remote;
    if ((search || (remote === null && LOCAL.has(project))) && remote?.mode !== "chosen") {
      // Reconnect can publish an already discovered picture, without another disk search.
      const local = search ? await discover(project) : LOCAL.get(project);
      if (local && (local.hash !== remote?.hash || remote?.unclaimed || (local.fingerprint && !remote?.fingerprint))) {
        result = UNAVAILABLE.has(project) ? local : await client?.logos.set(project, local).catch(error => {
          if (error instanceof ProjectLogoUnavailableError) UNAVAILABLE.add(project);
          return remote || local;
        }) || local;
      } else result = local ? remote || local : remote;
    }
    if ((VERSIONS.get(project) || 0) === version && result !== undefined) publish(project, result);
    if (!CACHE.has(project)) CACHE.set(project, null);
  })().finally(() => { INFLIGHT.delete(project); SCANNING.delete(project); notify(); });
  INFLIGHT.set(project, work);
  return work;
}

async function refreshFromHub(project: string) {
  // A change heard during discovery must not disappear behind its older in-flight read.
  await INFLIGHT.get(project);
  if (VISIBLE.has(project)) await load(project, "hub");
}

function watchEvents() {
  const generation = ++eventGeneration;
  void listen<string>("hub-event", event => {
    try {
      const value = JSON.parse(event.payload);
      if (value.type === "project-logo" && VISIBLE.has(value.project)) void refreshFromHub(value.project);
    } catch { /* Other hub events have no logo. */ }
  }).then(stop => { if (generation === eventGeneration) stopEvents = stop; else stop(); }).catch(() => {});
}

// Opening settings is an explicit discovery request; coalesce with an initial search in flight.
export const refreshProjectLogo = (project: string) => load(project, "disk");

export async function changeProjectLogo(project: string, automatic: boolean): Promise<boolean> {
  await INFLIGHT.get(project);
  if (UNAVAILABLE.has(project)) throw new ProjectLogoUnavailableError();
  const picture = automatic ? null : await chooseProjectLogo();
  if (!automatic && !picture) return false;
  VERSIONS.set(project, (VERSIONS.get(project) || 0) + 1);
  // An older discovery must finish before reset, otherwise its late upload can undo the reset.
  await INFLIGHT.get(project);
  const client = await clientFor(project);
  const saved = await client.logos.set(project, picture || { mode: "automatic" }).catch(error => {
    if (error instanceof ProjectLogoUnavailableError) { UNAVAILABLE.add(project); notify(); }
    throw error;
  });
  publish(project, saved);
  if (automatic) await load(project, "disk");
  return true;
}

function cornerMark(project: string, logo: ProjectLogo | null): string | null {
  if (!logo) return null;
  const peers = [...VISIBLE.keys()].filter(name => {
    const other = CACHE.get(name);
    return other && samePicture(logo, other);
  }).sort();
  if (peers.length < 2) return null;
  const used = new Set<string>();
  for (const peer of peers) {
    let mark = monogram(peer);
    const letters = peer.replace(/[^a-z0-9]/gi, "").toUpperCase();
    for (let i = 0; used.has(mark) && i < letters.length; i++) mark = letters.slice(i, i + 2);
    if (used.has(mark)) mark = String.fromCharCode(65 + peers.indexOf(peer) % 26);
    used.add(mark);
    if (peer === project) return mark;
  }
  return null;
}

export type ProjectArt = { changeUnavailable: boolean; src: string | null; logo: ProjectLogo | null; mark: string | null; broken: () => void };
export function useProjectIcon(project: string): ProjectArt {
  if (!CACHE.has(project)) {
    const saved = savedPicture(project);
    if (saved) CACHE.set(project, saved);
  }
  const [, render] = useReducer(n => n + 1, 0);
  useEffect(() => {
    LISTENERS.add(render);
    VISIBLE.set(project, (VISIBLE.get(project) || 0) + 1);
    if (LISTENERS.size === 1) watchEvents();
    void load(project, "initial"); notify();
    const refresh = () => { if (document.visibilityState !== "hidden") void refreshFromHub(project); };
    window.addEventListener("focus", refresh);
    window.addEventListener("online", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.removeEventListener("focus", refresh);
      window.removeEventListener("online", refresh);
      document.removeEventListener("visibilitychange", refresh);
      LISTENERS.delete(render);
      const count = (VISIBLE.get(project) || 1) - 1;
      if (count) VISIBLE.set(project, count); else VISIBLE.delete(project);
      if (!LISTENERS.size) { eventGeneration++; stopEvents?.(); stopEvents = undefined; }
      notify();
    };
  }, [project]);
  const logo = CACHE.get(project) || null;
  return { changeUnavailable: UNAVAILABLE.has(project), logo, src: logo ? `data:image/png;base64,${logo.data}` : null,
    mark: cornerMark(project, logo), broken: () => { publish(project, null); } };
}
