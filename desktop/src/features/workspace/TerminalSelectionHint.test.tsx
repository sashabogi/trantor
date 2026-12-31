// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TerminalPane } from "./TerminalPane";
import { makeTerminalDouble } from "./terminalDouble";
import { Terminals } from "../../v2/ui/BottomPanel/Terminals";
import { createShellStore, DEFAULT_SHELL_DEPS, type ShellSession } from "../../v2/ui/BottomPanel/shellStore";

// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class FakeSession implements ShellSession {
  el = document.createElement("div");
  cols = 80;
  rows = 24;
  write() {}
  onData() { return { dispose() {} }; }
  attach(parent: HTMLElement) { parent.appendChild(this.el); }
  show() {}
  fit() {}
  focus() {}
  onTitle() { return { dispose() {} }; }
  selection() { return ""; }
  paste() {}
  clear() {}
  dispose() { this.el.remove(); }
}

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  localStorage.removeItem("trantor.terminal.selection-hint");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
  clearMocks();
});

describe("terminal selection hint (#19103)", () => {
  it("sits below the terminal canvas in flex flow in TerminalPane instead of covering the last line", async () => {
    const d = makeTerminalDouble();
    await act(async () => root.render(<TerminalPane project="hint-flow" agent="codex" deps={d.deps} />));
    const pane = host.querySelector<HTMLElement>("[data-pane]");
    const hint = host.querySelector<HTMLElement>("[aria-label='Dismiss terminal selection hint']")?.parentElement;
    expect(pane?.className).toContain("flex-col");
    expect(hint).not.toBeNull();
    expect(hint?.className).not.toContain("absolute");
    expect(hint?.className).toContain("shrink-0");
    // The terminal host takes the flex-1 space above the hint bar, never behind it.
    const terminalBox = pane?.querySelector(":scope > div");
    expect(terminalBox?.className).toContain("flex-1");
    expect(terminalBox?.nextElementSibling).toBe(hint);
  });

  it("sits below the bottom-panel terminal canvas in Terminals instead of covering the last line", async () => {
    mockIPC(command => (command === "term_shell_open" ? 1 : undefined), { shouldMockEvents: true });
    const store = createShellStore({ ...DEFAULT_SHELL_DEPS, createSession: () => new FakeSession() });
    await act(async () => { root.render(<Terminals project="alpha" store={store} />); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    const hint = host.querySelector<HTMLElement>("[aria-label='Dismiss terminal selection hint']")?.parentElement;
    expect(hint).not.toBeNull();
    expect(hint?.className).not.toContain("absolute");
    expect(hint?.className).toContain("shrink-0");
    expect(hint?.parentElement?.className).toContain("flex-col");
    const terminalBox = hint?.previousElementSibling;
    expect(terminalBox?.className).toContain("flex-1");
    expect(terminalBox?.querySelector("[data-testid='terminal-host']")).not.toBeNull();
  });
});
