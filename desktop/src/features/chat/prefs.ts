import { invoke, isTauri } from "@tauri-apps/api/core";
// Chat panel preferences: reading-comfort dials (#5522) and the terminal tray's folded state
// (#5523), pure and persisted to localStorage as "trantor.chat.open"/"trantor.chat.dock",
// siblings of AppShell's own panel keys. The store is injected like TerminalDeps injects the
// pane's reach; every reader is total, falling back to the default rather than crash or lie.

/** The two-method surface localStorage has always had, narrowed so tests (and any embedding)
 *  can supply a faithful stand-in instead of a mocked global. */
export type Store = { getItem(key: string): string | null; setItem(key: string, value: string): void };

/** The DOM's own storage, reached lazily so importing this module never touches the window.
 *  Null when there is none or when it refuses to be read (private mode; some embeddable
 *  windows throw on access itself) — callers treat null as "nothing was ever persisted". */
export function domStore(): Store | null {
  try {
    const ls = globalThis.localStorage;
    return ls ? { getItem: k => ls.getItem(k), setItem: (k, v) => { ls.setItem(k, v); } } : null;
  } catch {
    return null;
  }
}

export type FontStep = "s" | "m" | "l";

/** The three reading sizes (#5522) as multipliers of the transcript's designed sizes. The chat
 *  root carries the chosen number as the `--chat-scale` custom property; only this panel's own
 *  transcript reads it, so M (exactly 1) IS the designed size and nothing global moves. */
export const FONT_SCALE = { s: 0.9, m: 1, l: 1.15 } satisfies Record<FontStep, number>;

export const FONT_STEPS: Array<{ step: FontStep; label: string }> = [
  // The menu words a person reads (#5556); the step values and the storage key above are the
  // machine's and do not move.
  { step: "s", label: "Small" },
  { step: "m", label: "Medium" },
  { step: "l", label: "Large" },
];

const FONT_KEY = "trantor.chat.font";

export function loadFontStep(store: Store | null = domStore()): FontStep {
  // The closed set checked by identity, not a substring guess: only a value this module
  // wrote counts, everything else reads as "never set".
  const raw = (() => { try { return store?.getItem(FONT_KEY) ?? null; } catch { return null; } })();
  return raw === "s" || raw === "l" ? raw : "m";
}

export function saveFontStep(step: FontStep, store: Store | null = domStore()): void {
  try { store?.setItem(FONT_KEY, step); } catch { /* a refusing store keeps this session's choice in memory only */ }
}

export function fontScale(step: FontStep): number {
  return FONT_SCALE[step];
}

/** The panel's sane size range per axis (#5522). Width is the right dock's cross-size, height
 *  the bottom dock's: below the minimum the transcript stops reading, above the maximum the
 *  chat stops being a panel and takes the surface it sits beside. */
export const PANEL_RANGE = {
  width: [320, 720],
  height: [220, 640],
} satisfies Record<"width" | "height", [number, number]>;

export function clampPanel(px: number, axis: "width" | "height"): number {
  const [min, max] = PANEL_RANGE[axis];
  return Math.min(max, Math.max(min, Math.round(px)));
}

/** The persisted size for one axis, or null when none was ever dragged — the caller then uses
 *  its designed default. A stored out-of-range number is clamped on read, because storage is
 *  somebody else's bytes and the panel's shape is this module's contract. */
export function loadPanelSize(axis: "width" | "height", store: Store | null = domStore()): number | null {
  let raw: string | null;
  try { raw = store?.getItem(`trantor.chat.${axis}`) ?? null; } catch { return null; }
  if (raw === null) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? clampPanel(n, axis) : null;
}

export function savePanelSize(axis: "width" | "height", px: number, store: Store | null = domStore()): void {
  try { store?.setItem(`trantor.chat.${axis}`, String(clampPanel(px, axis))); } catch { /* refusing store — this session only */ }
}

const TRAY_KEY = "trantor.chat.tray";

/** The terminal tray starts FOLDED (#5523): the transcript is the panel's job, and the live
 *  terminal is something you open on purpose. Absent or unreadable storage keeps it folded. */
export function loadTrayOpen(store: Store | null = domStore()): boolean {
  try { return store?.getItem(TRAY_KEY) === "1"; } catch { return false; }
}

export function saveTrayOpen(open: boolean, store: Store | null = domStore()): void {
  try { store?.setItem(TRAY_KEY, open ? "1" : "0"); } catch { /* refusing store — this session only */ }
}

const DISMISSED_KEY = "trantor.chat.handoff.dismissedAt";

/** The frac the handoff banner was last dismissed at (#5509 W1), or null when nothing was ever
 *  dismissed. An EPISODE marker, not a timestamp: it parks the re-offer until frac has grown
 *  another step, and a session change clears it (a new window is a new episode). Absent, foreign
 *  or negative bytes read as "never dismissed" — storage is a boundary, its bytes are decoded. */
export function loadDismissedAt(store: Store | null = domStore()): number | null {
  let raw: string | null;
  try { raw = store?.getItem(DISMISSED_KEY) ?? null; } catch { return null; }
  if (raw === null) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

export function saveDismissedAt(frac: number | null, store: Store | null = domStore()): void {
  // The seam's two-method store has no removeItem, so "cleared" is written as a sentinel that
  // loadDismissedAt decodes back to null (Number("none") is NaN).
  try { store?.setItem(DISMISSED_KEY, frac === null ? "none" : String(frac)); } catch { /* refusing store — this session only */ }
}

const TERMINAL_PROMPTS = "trantor.chat.terminalPrompts";
const promptListeners = new Set<() => void>();
let temporaryChoice: boolean | undefined;

export function terminalPromptsEnabled(): boolean {
  if (temporaryChoice !== undefined) return temporaryChoice;
  try { return domStore()?.getItem(TERMINAL_PROMPTS) !== "off"; }
  catch { return true; }
}

export function saveTerminalPrompts(enabled: boolean): void {
  temporaryChoice = enabled;
  try {
    const store = domStore();
    if (store) {
      store.setItem(TERMINAL_PROMPTS, enabled ? "on" : "off");
      temporaryChoice = undefined;
    }
  } catch { /* Keep the preference in memory when storage is unavailable. */ }
  promptListeners.forEach(listener => listener());
}

export function watchTerminalPrompts(listener: () => void) {
  promptListeners.add(listener);
  window.addEventListener("storage", listener);
  return () => {
    promptListeners.delete(listener);
    window.removeEventListener("storage", listener);
  };
}

export type SystemMessageMode = "all" | "compact" | "hide";
const SYSTEM_MESSAGES = "trantor.chat.systemMessages";
const systemMessageListeners = new Set<() => void>();
let temporarySystemMessages: SystemMessageMode | undefined;

export function systemMessageMode(): SystemMessageMode {
  if (temporarySystemMessages !== undefined) return temporarySystemMessages;
  try {
    const saved = domStore()?.getItem(SYSTEM_MESSAGES);
    return saved === "all" || saved === "hide" ? saved : "compact";
  } catch { return "compact"; }
}

export function saveSystemMessageMode(mode: SystemMessageMode): void {
  temporarySystemMessages = mode;
  try {
    const store = domStore();
    if (store) {
      store.setItem(SYSTEM_MESSAGES, mode);
      temporarySystemMessages = undefined;
    }
  } catch { /* Keep the preference in memory when storage is unavailable. */ }
  syncSystemMessageMode();
  systemMessageListeners.forEach(listener => listener());
}

function syncSystemMessageMode(): void {
  if (!isTauri()) return;
  void invoke("relay_chat_set", { systemMessages: systemMessageMode() })
    .catch(error => console.warn("Could not sync system message display to the phone", error));
}

// Sync the saved Mac preference on app load, even before opening a chat.
syncSystemMessageMode();

export function watchSystemMessageMode(listener: () => void) {
  syncSystemMessageMode();
  systemMessageListeners.add(listener);
  window.addEventListener("storage", listener);
  return () => {
    systemMessageListeners.delete(listener);
    window.removeEventListener("storage", listener);
  };
}

// A reader can intentionally stop at zero. Only "latest" or a missing preference means follow.
export function loadChatTop(project: string, store: Store | null = domStore()): number | null {
  try {
    const raw = store?.getItem("trantor.chat.scroll." + project);
    const top = raw ? Number(raw) : NaN;
    return Number.isFinite(top) && top >= 0 ? top : null;
  } catch { return null; }
}

export function saveChatTop(project: string, top: number | null, store: Store | null = domStore()): void {
  try { store?.setItem("trantor.chat.scroll." + project, String(top ?? "latest")); }
  catch { /* The mounted viewport still remembers the position. */ }
}
