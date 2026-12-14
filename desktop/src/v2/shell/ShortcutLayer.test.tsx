// @vitest-environment happy-dom
// Cmd+P and Cmd+Shift+P work from any screen, win over the editor, and work from a terminal on Cmd only.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { setPanelSlot } from "./panelSlots";
import { takeOpenIntent } from "./openIntent";
import { ShortcutLayer } from "./ShortcutLayer";
import type { Screen } from "../routes";
import type { Mode } from "./shellMode";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

let host: HTMLDivElement;
let root: Root;
const onNavigate = vi.fn();
const onMode = vi.fn();
const onSearch = vi.fn();
const onJump = vi.fn();

type Setup = { project?: string; screen?: Screen; mode?: Mode };
function mount({ project = "demo", screen = "dashboard", mode = "orchestrator" }: Setup = {}) {
  act(() => root.render(<ShortcutLayer project={project} screen={screen} mode={mode} onMode={onMode} onNavigate={onNavigate} onSearch={onSearch} onJump={onJump} />));
}
const press = (init: KeyboardEventInit, target: Element | Window = window) => act(() => { target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init })); });
const flush = () => act(async () => { await new Promise(r => setTimeout(r, 0)); });
const dialog = (name: string) => document.querySelector(`[role="dialog"][aria-label="${name}"]`);
const type = (input: HTMLInputElement, value: string) => act(() => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
});
const field = (name: string) => document.querySelector<HTMLInputElement>(`input[aria-label="${name}"]`);

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  mockIPC(command => (command === "search_files" ? JSON.stringify(["src/app/main.ts", "src/lib/util.ts"]) : null));
  onNavigate.mockClear(); onMode.mockClear(); onSearch.mockClear(); onJump.mockClear();
});
afterEach(() => { act(() => root.unmount()); host.remove(); clearMocks(); });

describe("Go to file", () => {
  it("opens on Cmd+P, finds files and opens the chosen one in the Workspace of the active project (#14619: no Code lens)", async () => {
    mount();
    press({ key: "p", metaKey: true });
    expect(dialog("Go to file")).not.toBeNull();
    type(field("Go to file")!, "main");
    await flush();
    const options = [...document.querySelectorAll('[role="option"]')];
    expect(options.map(o => o.textContent)).toEqual(["main.tssrc/app", "util.tssrc/lib"]);
    press({ key: "ArrowDown" }, field("Go to file")!);
    press({ key: "Enter" }, field("Go to file")!);
    expect(onNavigate).toHaveBeenCalledWith("workspace", "demo");
    expect(takeOpenIntent("demo")).toEqual({ kind: "file", path: "src/lib/util.ts" });
    expect(dialog("Go to file")).toBeNull();
  });

  it("says so and does nothing else when no project is active", () => {
    mount({ project: "" });
    press({ key: "p", metaKey: true });
    expect(dialog("Go to file")?.textContent).toContain("Open a project first");
    press({ key: "Enter" }, field("Go to file")!);
    expect(onNavigate).not.toHaveBeenCalled();
    press({ key: "Escape" }, field("Go to file")!);
    expect(dialog("Go to file")).toBeNull();
  });

  it("closes on a second Cmd+P", () => {
    mount();
    press({ key: "p", metaKey: true });
    press({ key: "p", metaKey: true });
    expect(dialog("Go to file")).toBeNull();
  });
});

describe("unified palette", () => {
  it("routes both app chords to the same search surface from ordinary fields", () => {
    mount();
    const ordinary = document.createElement("input"); host.append(ordinary);
    press({ key: "k", metaKey: true }, ordinary);
    press({ key: "P", metaKey: true, shiftKey: true }, ordinary);
    expect(onSearch).toHaveBeenCalledTimes(2);
    ordinary.remove();
  });
  it("opens Settings on Cmd+comma", () => {
    mount(); press({ key: ",", metaKey: true });
    expect(onNavigate).toHaveBeenCalledWith("settings");
  });
});

describe("where the chords apply", () => {
  it("wins over the editor: Monaco never sees Cmd+P or Cmd+Shift+P", () => {
    document.body.insertAdjacentHTML("beforeend", '<div class="monaco-editor"><textarea id="ed"></textarea></div>');
    const editor = document.getElementById("ed")!;
    const seen = vi.fn();
    editor.addEventListener("keydown", seen);
    mount();
    press({ key: "p", metaKey: true }, editor);
    expect(dialog("Go to file")).not.toBeNull();
    press({ key: "P", metaKey: true, shiftKey: true }, editor);
    expect(onSearch).toHaveBeenCalledTimes(1);
    expect(dialog("Go to file")).toBeNull();
    expect(seen).not.toHaveBeenCalled();
    press({ key: "a", metaKey: true }, editor);
    expect(seen).toHaveBeenCalledTimes(1);
    editor.closest(".monaco-editor")?.remove();
  });

  it("opens Go to file and the palette from inside a terminal on Cmd, but not on Ctrl (#14268)", () => {
    document.body.insertAdjacentHTML("beforeend", '<div class="xterm"><textarea id="term"></textarea></div>');
    const term = document.getElementById("term")!;
    mount();
    press({ key: "p", ctrlKey: true }, term);
    expect(dialog("Go to file")).toBeNull();
    press({ key: "p", metaKey: true }, term);
    expect(dialog("Go to file")).not.toBeNull();
    press({ key: "P", metaKey: true, shiftKey: true }, term);
    expect(onSearch).toHaveBeenCalledTimes(1);
    expect(dialog("Go to file")).toBeNull();
    term.closest(".xterm")?.remove();
  });

  it("leaves terminal Cmd+K and Ctrl chords to their owners", () => {
    mount({ screen: "workspace" });
    const event = new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true, cancelable: true });
    const terminal = document.createElement("div"); terminal.className = "xterm";
    const input = document.createElement("textarea"); terminal.append(input); host.append(terminal);
    act(() => { input.dispatchEvent(event); });
    press({ key: "P", ctrlKey: true, shiftKey: true }, input);
    press({ key: "`", ctrlKey: true }, input);
    expect(event.defaultPrevented).toBe(false);
    expect(onSearch).not.toHaveBeenCalled();
  });
});


it("restores each hidden Workspace pane by its registered keyboard chord", () => {
  const left = vi.fn(); const right = vi.fn(); const bottom = vi.fn();
  const clean = [setPanelSlot("left", { open: false, toggle: left }), setPanelSlot("right", { open: false, toggle: right }), setPanelSlot("bottom", { open: false, toggle: bottom })];
  try {
    mount({ screen: "workspace", mode: "developer" });
    press({ key: "b", metaKey: true }); press({ key: "b", metaKey: true, altKey: true }); press({ key: "`", code: "Backquote", ctrlKey: true });
    expect(left).toHaveBeenCalledOnce(); expect(right).toHaveBeenCalledOnce(); expect(bottom).toHaveBeenCalledOnce();
  } finally { clean.forEach(stop => stop()); }
});

describe("jump palette shortcut (Cmd-J / Ctrl-J)", () => {
  it("fires on Cmd-J and Ctrl-J outside text inputs, and inside the jump palette's own field", () => {
    mount();
    press({ key: "j", metaKey: true });
    press({ key: "j", ctrlKey: true });
    expect(onJump).toHaveBeenCalledTimes(2);

    const own = document.createElement("input");
    own.setAttribute("data-jump-palette-input", "");
    host.append(own);
    own.focus();
    press({ key: "j", metaKey: true }, own);
    press({ key: "j", ctrlKey: true }, window);
    expect(onJump).toHaveBeenCalledTimes(4);
    own.remove();
  });

  it("does not fire inside text inputs, textareas, or contenteditable regions", () => {
    mount();
    const input = document.createElement("input");
    const area = document.createElement("textarea");
    const editable = document.createElement("div");
    editable.setAttribute("contenteditable", "true");
    host.append(input, area, editable);

    press({ key: "j", metaKey: true }, input);
    press({ key: "j", ctrlKey: true }, input);
    input.focus();
    press({ key: "j", metaKey: true }, window);

    press({ key: "j", metaKey: true }, area);
    area.focus();
    press({ key: "j", ctrlKey: true }, window);

    press({ key: "j", metaKey: true }, editable);
    expect(onJump).not.toHaveBeenCalled();

    input.remove(); area.remove(); editable.remove();
  });
});
