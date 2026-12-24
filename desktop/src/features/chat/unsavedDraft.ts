// A draft reaches config.json through the app's main thread, so words typed just before that thread
// stops would be lost with it (#16846). This copy goes to WebKit's own storage at every edit and
// is dropped once the app confirms the save: a copy found at start is newer than config.json.
const key = (slot: string) => `trantor.draft.${slot}`;

export const unsavedDraft = {
  keep(slot: string, stored: string): void {
    try { localStorage.setItem(key(slot), stored); } catch { /* the debounced save remains */ }
  },
  read(slot: string): string | null {
    try { return localStorage.getItem(key(slot)); } catch { return null; }
  },
  /** Drops the copy, unless a later edit has replaced it. */
  saved(slot: string, stored: string): void {
    try { if (localStorage.getItem(key(slot)) === stored) localStorage.removeItem(key(slot)); } catch { /* storage unavailable */ }
  },
};
