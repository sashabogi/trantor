import { useCallback, useState, useSyncExternalStore } from "react";
import { readMode } from "../../shell/shellMode";
import type { JsonValue } from "../../../shared/api/client";

export const OPEN_KEY = "trantor.v2.workspace.chatOpen";
export const FILES_OPEN_KEY = "trantor.v2.workspace.filesOpen";
export const REVIEWS_RIGHT_KEY = "trantor.v2.workspace.reviewsRight";
export const REMEMBER_PROJECT_KEY = "trantor.v2.workspace.rememberProject";

export type SessionFace = "chat" | "terminal";
export type ReviewTarget =
  | { kind: "diff"; scope: string | null; path: string; machine?: string }
  | { kind: "commit"; scope: string | null; sha: string; path?: string };

export const sessionFaceKey = (project: string) => `trantor.v2.session.v1.${project}.face`;
export const reviewTargetKey = (project: string) => `trantor.v2.session.v1.${project}.review`;

function readBoolean(key: string): boolean {
  try { return localStorage.getItem(key) !== "false"; } catch { return true; }
}

function writeBoolean(key: string, value: boolean) {
  try { localStorage.setItem(key, String(value)); } catch { /* storage blocked: the choice lasts the session */ }
}

const preferenceListeners = new Set<() => void>();
const notifyPreferences = () => preferenceListeners.forEach(listener => listener());
export const reviewsRightEnabled = () => readBoolean(REVIEWS_RIGHT_KEY);
export const rememberProjectEnabled = () => readBoolean(REMEMBER_PROJECT_KEY);
export function saveReviewsRight(enabled: boolean) { writeBoolean(REVIEWS_RIGHT_KEY, enabled); notifyPreferences(); }
export function saveRememberProject(enabled: boolean) { writeBoolean(REMEMBER_PROJECT_KEY, enabled); notifyPreferences(); }
export function watchSessionPreferences(listener: () => void) {
  preferenceListeners.add(listener);
  window.addEventListener("storage", listener);
  return () => { preferenceListeners.delete(listener); window.removeEventListener("storage", listener); };
}
export const useReviewsRight = () => useSyncExternalStore(watchSessionPreferences, reviewsRightEnabled);
export const useRememberProject = () => useSyncExternalStore(watchSessionPreferences, rememberProjectEnabled);

export function readSessionFace(project: string): SessionFace {
  if (!rememberProjectEnabled()) return "chat";
  try { return localStorage.getItem(sessionFaceKey(project)) === "terminal" ? "terminal" : "chat"; }
  catch { return "chat"; }
}

function storedString(value: JsonValue | undefined): string | null {
  // SAFETY: localStorage is untrusted JSON; only non-empty strings enter a review target.
  // oxlint-disable-next-line anti-slop/no-runtime-typeof
  return typeof value === "string" && value ? value : null;
}

export function readReviewTarget(project: string): ReviewTarget | null {
  if (!rememberProjectEnabled()) return null;
  try {
    const raw = localStorage.getItem(reviewTargetKey(project));
    if (!raw) return null;
    const value: JsonValue = JSON.parse(raw);
    if (!(value instanceof Object) || Array.isArray(value)) return null;
    const scope = storedString(value.scope);
    if (value.kind === "diff") {
      const path = storedString(value.path);
      if (!path) return null;
      const target: ReviewTarget = { kind: "diff", scope, path };
      const machine = storedString(value.machine);
      if (machine) target.machine = machine;
      return target;
    }
    if (value.kind === "commit") {
      const sha = storedString(value.sha);
      if (!sha) return null;
      const target: ReviewTarget = { kind: "commit", scope, sha };
      const path = storedString(value.path);
      if (path) target.path = path;
      return target;
    }
    return null;
  } catch { return null; }
}

function writeProjectValue(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch { /* storage blocked: the choice lasts the session */ }
}

export function useSessionFace(project: string) {
  const remember = useRememberProject();
  const [held, setHeld] = useState(() => ({ project, face: readSessionFace(project) }));
  if (held.project !== project) setHeld({ project, face: readSessionFace(project) });
  const face = held.project === project ? held.face : readSessionFace(project);
  const setFace = useCallback((next: SessionFace) => {
    setHeld({ project, face: next });
    if (remember) writeProjectValue(sessionFaceKey(project), next);
  }, [project, remember]);
  return { face, setFace };
}

export function useReviewTarget(project: string) {
  const remember = useRememberProject();
  const [held, setHeld] = useState(() => ({ project, target: readReviewTarget(project) }));
  if (held.project !== project) setHeld({ project, target: readReviewTarget(project) });
  const target = held.project === project ? held.target : readReviewTarget(project);
  const setTarget = useCallback((next: ReviewTarget | null) => {
    setHeld({ project, target: next });
    if (remember) writeProjectValue(reviewTargetKey(project), next ? JSON.stringify(next) : null);
  }, [project, remember]);
  return { target, setTarget };
}

/** Where one side column keeps its open state, and the state when nothing was stored. */
export type ColumnConfig = { openKey: string; defaultOpen: () => boolean };

export const CHAT_COLUMN: ColumnConfig = { openKey: OPEN_KEY, defaultOpen: () => true };
// #13987 drill: Orchestrator mode keeps files out of the way (a rail); Developer mode opens them. A stored choice wins.
export const FILES_COLUMN: ColumnConfig = { openKey: FILES_OPEN_KEY, defaultOpen: () => readMode() === "developer" };

function readOpen(cfg: ColumnConfig): boolean {
  try {
    const v = localStorage.getItem(cfg.openKey);
    return v === "true" ? true : v === "false" ? false : cfg.defaultOpen();
  } catch { return cfg.defaultOpen(); }
}

function useColumn(cfg: ColumnConfig) {
  const [open, setOpenState] = useState(() => readOpen(cfg));
  const setOpen = useCallback((o: boolean) => {
    setOpenState(o);
    try { localStorage.setItem(cfg.openKey, String(o)); } catch { /* storage blocked: the choice lasts the session */ }
  }, [cfg]);
  return { open, setOpen };
}

export const useChatColumn = () => useColumn(CHAT_COLUMN);
export const useFilesColumn = () => useColumn(FILES_COLUMN);
