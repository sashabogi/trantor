// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { appChordFromTerminal, formatShortcut, inTerminal, isBlockedByTextInput, isJumpPaletteInput, isTerminalClear, isTextInput, jumpDigitOf, matchesShortcut } from "./shortcuts";

const key = (init: KeyboardEventInit) => new KeyboardEvent("keydown", init);

describe("matchesShortcut", () => {
  it("takes Command or Control for Mod and requires the exact shift state", () => {
    expect(matchesShortcut(key({ key: "p", metaKey: true }), "Mod+P")).toBe(true);
    expect(matchesShortcut(key({ key: "p", ctrlKey: true }), "Mod+P")).toBe(true);
    expect(matchesShortcut(key({ key: "p" }), "Mod+P")).toBe(false);
    expect(matchesShortcut(key({ key: "P", metaKey: true, shiftKey: true }), "Mod+P")).toBe(false);
    expect(matchesShortcut(key({ key: "P", metaKey: true, shiftKey: true }), "Mod+Shift+P")).toBe(true);
    expect(matchesShortcut(key({ key: "p", metaKey: true, altKey: true }), "Mod+P")).toBe(false);
  });

  it("matches the backtick by its key code and wants a literal Control", () => {
    expect(matchesShortcut(key({ key: "Dead", code: "Backquote", ctrlKey: true }), "Ctrl+`")).toBe(true);
    expect(matchesShortcut(key({ key: "`", metaKey: true }), "Ctrl+`")).toBe(false);
  });
});

describe("formatShortcut", () => {
  it("spells the chord for a Mac and for other systems", () => {
    expect(formatShortcut("Mod+Shift+P", true)).toBe("⌘⇧P");
    expect(formatShortcut("Mod+Shift+P", false)).toBe("Ctrl+Shift+P");
    expect(formatShortcut("Ctrl+`", true)).toBe("⌃`");
    expect(formatShortcut("Ctrl+`", false)).toBe("Ctrl+`");
  });
});

describe("inTerminal", () => {
  it("is true only for a target inside an xterm", () => {
    const host = document.createElement("div");
    host.innerHTML = '<div class="xterm"><textarea></textarea></div><textarea id="other"></textarea>';
    document.body.append(host);
    const fire = (el: Element | null) => {
      let seen = false;
      el?.addEventListener("keydown", e => { seen = e instanceof KeyboardEvent && inTerminal(e); }, { once: true });
      el?.dispatchEvent(key({ key: "p", bubbles: true }));
      return seen;
    };
    expect(fire(host.querySelector(".xterm textarea"))).toBe(true);
    expect(fire(host.querySelector("#other"))).toBe(false);
    host.remove();
  });
});

describe("terminal keys (#14268)", () => {
  it("keeps copy, paste and clear with the terminal and gives other Command chords to the app", () => {
    for (const k of ["c", "v", "k", "a"]) expect(appChordFromTerminal(key({ key: k, metaKey: true }))).toBe(false);
    expect(appChordFromTerminal(key({ key: "p", metaKey: true }))).toBe(true);
    expect(appChordFromTerminal(key({ key: "k", ctrlKey: true }))).toBe(false);
  });

  it("clears on Command+K only", () => {
    expect(isTerminalClear(key({ key: "k", metaKey: true }))).toBe(true);
    expect(isTerminalClear(key({ key: "K", metaKey: true, shiftKey: true }))).toBe(false);
    expect(isTerminalClear(key({ key: "k", ctrlKey: true }))).toBe(false);
    expect(isTerminalClear(new KeyboardEvent("keyup", { key: "k", metaKey: true }))).toBe(false);
  });
});

describe("text input guard and jump digits", () => {
  it("recognizes text inputs and exempts the jump palette's own input", () => {
    const text = document.createElement("input");
    const check = document.createElement("input");
    check.type = "checkbox";
    const area = document.createElement("textarea");
    const editable = document.createElement("div");
    editable.setAttribute("contenteditable", "true");
    const own = document.createElement("input");
    own.setAttribute("data-jump-palette-input", "");
    document.body.append(text, check, area, editable, own);
    try {
      expect(isTextInput(text)).toBe(true);
      expect(isTextInput(check)).toBe(false);
      expect(isTextInput(area)).toBe(true);
      expect(isTextInput(editable)).toBe(true);
      expect(isJumpPaletteInput(own)).toBe(true);
      expect(isJumpPaletteInput(text)).toBe(false);

      const blocked = new KeyboardEvent("keydown", { key: "j", metaKey: true, bubbles: true });
      Object.defineProperty(blocked, "target", { value: text });
      expect(isBlockedByTextInput(blocked)).toBe(true);

      const allowed = new KeyboardEvent("keydown", { key: "j", metaKey: true, bubbles: true });
      Object.defineProperty(allowed, "target", { value: own });
      expect(isBlockedByTextInput(allowed)).toBe(false);
    } finally {
      text.remove(); check.remove(); area.remove(); editable.remove(); own.remove();
    }
  });

  it("extracts Cmd-1..6 and Ctrl-1..6 digits and ignores others", () => {
    expect(jumpDigitOf(key({ key: "1", metaKey: true }))).toBe(1);
    expect(jumpDigitOf(key({ key: "6", ctrlKey: true }))).toBe(6);
    expect(jumpDigitOf(key({ key: "é", code: "Digit2", metaKey: true }))).toBe(2);
    expect(jumpDigitOf(key({ key: "7", metaKey: true }))).toBeNull();
    expect(jumpDigitOf(key({ key: "1" }))).toBeNull();
    expect(jumpDigitOf(key({ key: "1", metaKey: true, shiftKey: true }))).toBeNull();
    expect(jumpDigitOf(key({ key: "1", metaKey: true, altKey: true }))).toBeNull();
  });
});
