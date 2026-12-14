// Shortcut strings such as "Mod+Shift+P": matching a key event and spelling the chord for a person.
type Chord = { mod: boolean; ctrl: boolean; shift: boolean; alt: boolean; key: string };

function parse(shortcut: string): Chord {
  const parts = shortcut.split("+");
  const key = (parts.pop() ?? "").toLowerCase();
  const has = (name: string) => parts.includes(name);
  return { mod: has("Mod"), ctrl: has("Ctrl"), shift: has("Shift"), alt: has("Alt"), key };
}

function keyMatches(event: KeyboardEvent, key: string): boolean {
  if (key === "`") return event.code === "Backquote" || event.key === "`";
  return event.key.toLowerCase() === key;
}

/** Mod is Command or Control, as the search palette already treats it. */
export function matchesShortcut(event: KeyboardEvent, shortcut: string): boolean {
  const chord = parse(shortcut);
  if (event.altKey !== chord.alt || event.shiftKey !== chord.shift) return false;
  const modDown = event.metaKey || event.ctrlKey;
  if (chord.mod ? !modDown : event.metaKey || event.ctrlKey !== chord.ctrl) return false;
  return keyMatches(event, chord.key);
}

function isMac(): boolean {
  return /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
}

const MAC_SYMBOL = new Map([["Mod", "⌘"], ["Ctrl", "⌃"], ["Shift", "⇧"], ["Alt", "⌥"]]);
const PC_NAME = new Map([["Mod", "Ctrl"]]);

export function formatShortcut(shortcut: string, mac: boolean = isMac()): string {
  const parts = shortcut.split("+");
  const key = parts.pop() ?? "";
  const shown = key.length === 1 ? key.toUpperCase() : key;
  if (mac) return [...parts.map(p => MAC_SYMBOL.get(p) ?? p), shown].join("");
  return [...parts.map(p => PC_NAME.get(p) ?? p), shown].join("+");
}

/** True when the event comes from inside a terminal, which keeps every key for itself. */
export function inTerminal(event: KeyboardEvent): boolean {
  return event.target instanceof Element && event.target.closest(".xterm") !== null;
}

/** Command chords reach the app from inside a terminal (#14268); Ctrl+key stays with the shell, and copy, paste and clear stay with the terminal. */
export function appChordFromTerminal(event: KeyboardEvent): boolean {
  return event.metaKey && !event.ctrlKey && !["c", "v", "x", "a", "k"].includes(event.key.toLowerCase());
}

/** #14268: Cmd+K clears a focused terminal like VS Code; every other key is the app's or the terminal's as before. */
export function isTerminalClear(event: KeyboardEvent): boolean {
  return event.type === "keydown" && event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "k";
}

const NON_TEXT_INPUT_TYPES = new Set([
  "button", "checkbox", "color", "file", "hidden", "image", "radio", "range", "reset", "submit",
]);

function elementOf(target: EventTarget | null): HTMLElement | null {
  if (target instanceof HTMLElement) return target;
  if (target instanceof Node) return target.parentElement;
  return null;
}

export function isTextInput(target: EventTarget | null): boolean {
  const el = elementOf(target);
  if (!el) return false;
  if (el.isContentEditable) return true;
  const editableAncestor = el.closest("[contenteditable]");
  if (editableAncestor) {
    const val = editableAncestor.getAttribute("contenteditable")?.toLowerCase();
    if (val === "" || val === "true" || val === "plaintext-only") return true;
  }
  if (el.tagName === "TEXTAREA") return true;
  if (el.tagName === "INPUT") {
    const type = (el.getAttribute("type") ?? "text").toLowerCase();
    return !NON_TEXT_INPUT_TYPES.has(type);
  }
  return el.getAttribute("role") === "textbox";
}

export function isJumpPaletteInput(target: EventTarget | null): boolean {
  const el = elementOf(target);
  return Boolean(el?.closest("[data-jump-palette-input]"));
}

export function isBlockedByTextInput(event: KeyboardEvent): boolean {
  const target = event.target;
  if (isJumpPaletteInput(target)) return false;
  if (isTextInput(target)) {
    if (inTerminal(event) && appChordFromTerminal(event)) return false;
    return true;
  }
  const el = elementOf(target);
  if (!el || el === document.body || el === document.documentElement) {
    const active = document.activeElement;
    if (isJumpPaletteInput(active)) return false;
    if (isTextInput(active)) {
      if (active instanceof Element && active.closest(".xterm") !== null && appChordFromTerminal(event)) return false;
      return true;
    }
  }
  return false;
}

export function jumpDigitOf(event: KeyboardEvent): number | null {
  if (event.altKey || event.shiftKey || !(event.metaKey || event.ctrlKey)) return null;
  if (/^[1-6]$/.test(event.key)) return Number(event.key);
  const match = /^Digit([1-6])$/.exec(event.code);
  return match ? Number(match[1]) : null;
}
