import type { ReviewTarget } from "./chatColumnState";

export type ReviewTab = { id: string; target: ReviewTarget; pinned: boolean };
export type ReviewTabsState = { tabs: ReviewTab[]; activeId: string | null };

export const EMPTY_REVIEW_TABS: ReviewTabsState = { tabs: [], activeId: null };

export function reviewTabId(target: ReviewTarget): string {
  return JSON.stringify([target.kind, target.scope, target.kind === "diff" ? target.machine ?? null : target.sha, target.path ?? null]);
}

export function activeReviewTab(state: ReviewTabsState): ReviewTab | null {
  return state.tabs.find(tab => tab.id === state.activeId) ?? null;
}

export function openReviewTab(state: ReviewTabsState, target: ReviewTarget, preview: boolean): ReviewTabsState {
  const id = reviewTabId(target);
  const existing = state.tabs.find(tab => tab.id === id);
  if (existing) return { ...state, activeId: id };
  const tab = { id, target, pinned: !preview };
  const previewAt = preview ? state.tabs.findIndex(open => !open.pinned) : -1;
  if (previewAt >= 0) {
    return { tabs: state.tabs.map((open, index) => index === previewAt ? tab : open), activeId: id };
  }
  return { tabs: [...state.tabs, tab], activeId: id };
}

export function pinReviewTab(state: ReviewTabsState, id: string): ReviewTabsState {
  return { ...state, tabs: state.tabs.map(tab => tab.id === id ? { ...tab, pinned: true } : tab) };
}

export function closeReviewTab(state: ReviewTabsState, id: string): ReviewTabsState {
  const at = state.tabs.findIndex(tab => tab.id === id);
  if (at < 0) return state;
  const tabs = state.tabs.filter(tab => tab.id !== id);
  if (id !== state.activeId) return { tabs, activeId: state.activeId };
  const next = tabs[at] ?? tabs[at - 1] ?? null;
  return { tabs, activeId: next?.id ?? null };
}

export function closeOtherReviewTabs(state: ReviewTabsState, id: string): ReviewTabsState {
  const kept = state.tabs.find(tab => tab.id === id);
  return kept ? { tabs: [kept], activeId: id } : state;
}

export function closeAllReviewTabs(): ReviewTabsState {
  return EMPTY_REVIEW_TABS;
}
