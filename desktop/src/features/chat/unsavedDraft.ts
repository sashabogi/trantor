// A draft reaches config.json through the app's main thread, so words typed just before that thread
// stops would be lost with it (#16846). This copy goes to WebKit's own storage at every edit and
// is dropped once the app confirms the save: a copy found at start is newer than config.json.
const key = (slot: string) => `trantor.draft.${slot}`;
// Words written before the slot's saved draft could be read. They wait beside it: under the slot's
// own key they would replace a draft nobody has seen yet (#18935).
const early = (slot: string) => `trantor.draft-early.${slot}`;

export const unsavedDraft = {
  keep(slot: string, stored: string): void {
    try { localStorage.setItem(key(slot), stored); } catch { /* the debounced save remains */ }
  },
  read(slot: string): string | null {
    try { return localStorage.getItem(key(slot)); } catch { return null; }
  },
  keepEarly(slot: string, stored: string): void {
    try {
      if (stored === "null") localStorage.removeItem(early(slot)); else localStorage.setItem(early(slot), stored);
    } catch { /* they stay in memory until the read succeeds */ }
  },
  readEarly(slot: string): string | null {
    try { return localStorage.getItem(early(slot)); } catch { return null; }
  },
  /** Drops the copy, unless a later edit has replaced it. */
  saved(slot: string, stored: string): void {
    try { if (localStorage.getItem(key(slot)) === stored) localStorage.removeItem(key(slot)); } catch { /* storage unavailable */ }
  },
};
