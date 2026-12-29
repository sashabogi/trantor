import { useCallback, useState, useSyncExternalStore } from "react";
import { readMode } from "../../shell/shellMode";
import type { JsonValue } from "../../../shared/api/client";
import { activeReviewTab, closeAllReviewTabs, closeOtherReviewTabs, closeReviewTab, EMPTY_REVIEW_TABS, openReviewTab, pinReviewTab, reviewTabId, type ReviewTabsState } from "./reviewTabsModel";

export const OPEN_KEY = "trantor.v2.workspace.chatOpen";
export const FILES_OPEN_KEY = "trantor.v2.workspace.filesOpen";
export const REVIEWS_RIGHT_KEY = "trantor.v2.workspace.reviewsRight";
const AUTO_PREVIEW_KEY = "trantor.v2.workspace.autoPreview";
const FIND_SERVERS_KEY = "trantor.v2.workspace.findServers";
export const REVIEW_PREVIEWS_KEY = "trantor.v2.workspace.reviewPreviews";
export const REMEMBER_PROJECT_KEY = "trantor.v2.workspace.rememberProject";

export type SessionFace = "chat" | "terminal";
export type ReviewTarget =
  | { kind: "diff"; scope: string | null; path: string; machine?: string }
  | { kind: "commit"; scope: string | null; sha: string; path?: string };

export const sessionFaceKey = (project: string) => `trantor.v2.session.v1.${project}.face`;
export const reviewTargetKey = (project: string) => `trantor.v2.session.v1.${project}.review`;
export const reviewTabsKey = (project: string) => `trantor.v2.session.v1.${project}.reviewTabs`;

function readBoolean(key: string): boolean {
  try { return localStorage.getItem(key) !== "false"; } catch { return true; }
}

function writeBoolean(key: string, value: boolean) {
  try { localStorage.setItem(key, String(value)); } catch { /* storage blocked: the choice lasts the session */ }
}

const preferenceListeners = new Set<() => void>();
const notifyPreferences = () => preferenceListeners.forEach(listener => listener());
export const autoPreviewEnabled = () => readBoolean(AUTO_PREVIEW_KEY);
export function saveAutoPreview(enabled: boolean) { writeBoolean(AUTO_PREVIEW_KEY, enabled); notifyPreferences(); }
export const findServersEnabled = () => readBoolean(FIND_SERVERS_KEY);
export function saveFindServers(enabled: boolean) { writeBoolean(FIND_SERVERS_KEY, enabled); notifyPreferences(); }
export const reviewTabsEnabled = () => readBoolean(REVIEWS_RIGHT_KEY);
export const reviewPreviewsEnabled = () => readBoolean(REVIEW_PREVIEWS_KEY);
export const rememberProjectEnabled = () => readBoolean(REMEMBER_PROJECT_KEY);
export function saveReviewTabsEnabled(enabled: boolean) { writeBoolean(REVIEWS_RIGHT_KEY, enabled); notifyPreferences(); }
export function saveReviewPreviews(enabled: boolean) { writeBoolean(REVIEW_PREVIEWS_KEY, enabled); notifyPreferences(); }
export function saveRememberProject(enabled: boolean) { writeBoolean(REMEMBER_PROJECT_KEY, enabled); notifyPreferences(); }
export function watchSessionPreferences(listener: () => void) {
  preferenceListeners.add(listener);
  window.addEventListener("storage", listener);
  return () => { preferenceListeners.delete(listener); window.removeEventListener("storage", listener); };
}
export const useReviewTabsEnabled = () => useSyncExternalStore(watchSessionPreferences, reviewTabsEnabled);
export const useRememberProject = () => useSyncExternalStore(watchSessionPreferences, rememberProjectEnabled);

export function readSessionFace(project: string): SessionFace {
  const fallback = readMode() === "developer" ? "terminal" : "chat";
  if (!rememberProjectEnabled()) return fallback;
  try {
    const saved = localStorage.getItem(sessionFaceKey(project));
    return saved === "terminal" || saved === "chat" ? saved : fallback;
  } catch { return fallback; }
}

function storedString(value: JsonValue | undefined): string | null {
  // SAFETY: localStorage is untrusted JSON; only non-empty strings enter a review target.
  // oxlint-disable-next-line anti-slop/no-runtime-typeof
  return typeof value === "string" && value ? value : null;
}

function parseReviewTarget(value: JsonValue | undefined): ReviewTarget | null {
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
}

function readLegacyReviewTarget(project: string): ReviewTarget | null {
  try {
    const raw = localStorage.getItem(reviewTargetKey(project));
    if (!raw) return null;
    const value: JsonValue = JSON.parse(raw);
    return parseReviewTarget(value);
  } catch { return null; }
}

export function readReviewTabs(project: string): ReviewTabsState {
  if (!rememberProjectEnabled()) return EMPTY_REVIEW_TABS;
  try {
    const raw = localStorage.getItem(reviewTabsKey(project));
    if (!raw) {
      const legacy = readLegacyReviewTarget(project);
      return legacy ? openReviewTab(EMPTY_REVIEW_TABS, legacy, true) : EMPTY_REVIEW_TABS;
    }
    const value: JsonValue = JSON.parse(raw);
    if (!(value instanceof Object) || Array.isArray(value) || !Array.isArray(value.tabs)) return EMPTY_REVIEW_TABS;
    const seen = new Set<string>();
    const tabs = value.tabs.flatMap(entry => {
      if (!(entry instanceof Object) || Array.isArray(entry)) return [];
      const target = parseReviewTarget(entry.target);
      if (!target) return [];
      const id = reviewTabId(target);
      if (seen.has(id)) return [];
      seen.add(id);
      return [{ id, target, pinned: entry.pinned === true }];
    });
    const storedActive = storedString(value.activeId);
    const activeId = tabs.find(tab => tab.id === storedActive)?.id ?? tabs[0]?.id ?? null;
    return { tabs, activeId };
  } catch { return EMPTY_REVIEW_TABS; }
}

export function readReviewTarget(project: string): ReviewTarget | null {
  return activeReviewTab(readReviewTabs(project))?.target ?? null;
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

export function useReviewTabs(project: string) {
  const remember = useRememberProject();
  const [held, setHeld] = useState(() => ({ project, state: readReviewTabs(project) }));
  if (held.project !== project) setHeld({ project, state: readReviewTabs(project) });
  const state = held.project === project ? held.state : readReviewTabs(project);
  const commit = useCallback((next: ReviewTabsState) => {
    setHeld({ project, state: next });
    if (!remember) return;
    writeProjectValue(reviewTabsKey(project), next.tabs.length ? JSON.stringify(next) : null);
    writeProjectValue(reviewTargetKey(project), activeReviewTab(next)?.target ? JSON.stringify(activeReviewTab(next)?.target) : null);
  }, [project, remember]);
  const open = useCallback((target: ReviewTarget) => commit(openReviewTab(state, target, reviewPreviewsEnabled())), [commit, state]);
  const activate = useCallback((id: string) => {
    if (state.tabs.some(tab => tab.id === id)) commit({ ...state, activeId: id });
  }, [commit, state]);
  const pin = useCallback((id: string) => commit(pinReviewTab(state, id)), [commit, state]);
  const pinActive = useCallback(() => {
    if (state.activeId) commit(pinReviewTab(state, state.activeId));
  }, [commit, state]);
  const close = useCallback((id: string) => commit(closeReviewTab(state, id)), [commit, state]);
  const closeOthers = useCallback((id: string) => commit(closeOtherReviewTabs(state, id)), [commit, state]);
  const closeAll = useCallback(() => commit(closeAllReviewTabs()), [commit]);
  return { ...state, target: activeReviewTab(state)?.target ?? null, open, activate, pin, pinActive, close, closeOthers, closeAll };
}

export function useReviewTarget(project: string) {
  const reviews = useReviewTabs(project);
  const setTarget = useCallback((next: ReviewTarget | null) => { if (next) reviews.open(next); else reviews.closeAll(); }, [reviews.open, reviews.closeAll]);
  return { target: reviews.target, setTarget };
}

/** Where one side column keeps its open state, and the state when nothing was stored. */
export type ColumnConfig = { openKey: string; defaultOpen: () => boolean };

export const CHAT_COLUMN: ColumnConfig = { openKey: OPEN_KEY, defaultOpen: () => true };
// Open Changes beside the project icons on first use. An explicit collapse still wins.
export const FILES_COLUMN: ColumnConfig = { openKey: FILES_OPEN_KEY, defaultOpen: () => true };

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

const previewOpenKey = (project: string) => `trantor.v2.workspace.previewOpen.${project}`;
export function readPreviewOpen(project: string): boolean {
  try { return localStorage.getItem(previewOpenKey(project)) === "true"; } catch { return false; }
}
export function savePreviewOpen(project: string, open: boolean) {
  writeBoolean(previewOpenKey(project), open);
}

// The old app-wide flag is deliberately not migrated to any project.
export function usePreviewColumn(project: string) {
  const [held, setHeld] = useState(() => ({ project, open: readPreviewOpen(project) }));
  const open = held.project === project ? held.open : readPreviewOpen(project);
  if (held.project !== project) setHeld({ project, open });
  const setOpen = useCallback((open: boolean) => {
    setHeld({ project, open });
    savePreviewOpen(project, open);
  }, [project]);
  return { open, setOpen };
}
export const useChatColumn = () => useColumn(CHAT_COLUMN);
export const useFilesColumn = () => useColumn(FILES_COLUMN);
