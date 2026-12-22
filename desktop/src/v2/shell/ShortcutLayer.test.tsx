// @vitest-environment happy-dom
// Cmd+P and Cmd+Shift+P work from any screen, win over the editor, and work from a terminal on Cmd only.
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { setPanelSlot } from "./panelSlots";
import { takeOpenIntent } from "./openIntent";
import { SeatPane, SeatPaneHosts } from "../screens/Workspace/SeatPane";
import { DEFAULT_PANES, WorkspacePanesContext } from "../screens/Workspace/panes";
import type { SeatView } from "../screens/Workspace/seatModel";
import { HubClient } from "../../shared/api/client";
import { RightPanel } from "../screens/Workspace/RightPanel";
import { KeyboardPage } from "../screens/Settings/KeyboardPage";
import { getCommands } from "./commands";
import { FLIP_COMMAND, useSessionFlip } from "./shellCommands";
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
const onFlip = vi.fn();
function FlipOwner() { useSessionFlip(onFlip); return null; }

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
  const memory = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => memory.get(key) ?? null,
    setItem: (key: string, value: string) => { memory.set(key, value); },
    removeItem: (key: string) => { memory.delete(key); },
  });
  onFlip.mockClear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  mockIPC(command => (command === "search_files" ? JSON.stringify(["src/app/main.ts", "src/lib/util.ts"]) : null));
  onNavigate.mockClear(); onMode.mockClear(); onSearch.mockClear(); onJump.mockClear();
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); clearMocks(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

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


describe("Flip Chat/Terminal", () => {
  const mountSettings = (owner = true, screen: Screen = "workspace") => act(() => root.render(<>
    <ShortcutLayer project="demo" screen={screen} mode="orchestrator" onMode={onMode} onNavigate={onNavigate} onSearch={onSearch} onJump={onJump} />
    {owner && <FlipOwner />}
    <KeyboardPage />
  </>));
  const button = (label: string) => {
    const found = [...host.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent === label);
    if (!found) throw new Error("Missing button: " + label);
    return found;
  };
  const click = (label: string) => act(() => button(label).click());
  const record = (init: KeyboardEventInit) => {
    click("Rebind");
    press(init, host.querySelector('[aria-label="Rebind Flip Chat/Terminal"]')!);
  };

  it("registers Shift-J separately from Jump and runs from a terminal on Cmd only", () => {
    mountSettings();
    expect(getCommands().find(c => c.id === FLIP_COMMAND)?.shortcut).toBe("Mod+Shift+J");
    press({ key: "J", metaKey: true, shiftKey: true });
    press({ key: "j", metaKey: true });
    expect(onFlip).toHaveBeenCalledOnce();
    expect(onJump).toHaveBeenCalledOnce();
    const terminal = document.createElement("div"); terminal.className = "xterm";
    const input = document.createElement("textarea"); terminal.append(input); host.append(terminal);
    press({ key: "J", metaKey: true, shiftKey: true }, input);
    press({ key: "J", ctrlKey: true, shiftKey: true }, input);
    expect(onFlip).toHaveBeenCalledTimes(2);
  });

  it("does nothing outside the workspace or after the face owner unmounts", () => {
    mountSettings(true, "settings");
    press({ key: "J", metaKey: true, shiftKey: true });
    mountSettings(false);
    press({ key: "J", metaKey: true, shiftKey: true });
    expect(onFlip).not.toHaveBeenCalled();
  });

  it.each([
    [{ key: "j", metaKey: true }, "Jump to seat or session"],
    [{ key: "n", metaKey: true }, "New file"],
    [{ key: "P", metaKey: true, shiftKey: true }, "Search and commands"],
    [{ key: "`", ctrlKey: true }, "Toggle bottom panel"],
    [{ key: "`", metaKey: true }, "Toggle bottom panel"],
    [{ key: "k", metaKey: true, shiftKey: true }, "stays with the terminal"],
  ])("rejects conflicting bindings without running their command: %j", (chord, title) => {
    mountSettings(false, "settings"); record(chord);
    expect(host.querySelector('[role="alert"]')?.textContent).toContain(title);
    expect(getCommands().find(c => c.id === FLIP_COMMAND)?.shortcut).toBe("Mod+Shift+J");
    expect(onJump).not.toHaveBeenCalled(); expect(onSearch).not.toHaveBeenCalled();
  });

  it("rebinds immediately, persists across remount, disables without losing the settings row, and resets", () => {
    mountSettings(); record({ key: "u", metaKey: true, shiftKey: true });
    expect(host.querySelector('[role="alert"]')).toBeNull();
    press({ key: "J", metaKey: true, shiftKey: true });
    expect(onFlip).not.toHaveBeenCalled();
    press({ key: "U", metaKey: true, shiftKey: true });
    expect(onFlip).toHaveBeenCalledOnce();
    act(() => root.render(null)); mountSettings();
    expect(getCommands().find(c => c.id === FLIP_COMMAND)?.shortcut).toBe("Mod+Shift+U");
    click("Disable");
    press({ key: "U", metaKey: true, shiftKey: true });
    press({ key: "J", metaKey: true, shiftKey: true });
    expect(onFlip).toHaveBeenCalledOnce();
    expect(host.textContent).toContain("Disabled");
    act(() => root.render(null)); mountSettings();
    expect(getCommands().find(c => c.id === FLIP_COMMAND)?.shortcut).toBe("");
    click("Reset");
    press({ key: "J", metaKey: true, shiftKey: true });
    press({ key: "j", metaKey: true });
    expect(onFlip).toHaveBeenCalledTimes(2);
    expect(onJump).toHaveBeenCalledOnce();
  });
});


const seat = (agent: string, isOrchestrator = false): SeatView => ({
  key: agent, agent, label: agent, brand: "codex", session: `${agent}:demo`, presence: "ready", words: "ready", isOrchestrator,
  target: { key: agent, label: agent, brand: "codex", isOrchestrator, agent, session: `${agent}:demo`, online: true, machine: "mac", status: "idle" },
});
const orch = seat("orchestrator", true);
const runner = seat("codex-8");
const panes = { ...DEFAULT_PANES, TerminalPane: () => <div className="xterm"><textarea aria-label="Terminal input" /></div> };
const client = new HubClient("http://hub.test", async () => ({ status: 200, body: JSON.stringify({ peers: [], messages: [], holds: [] }) }));

function SessionPanels({ chat = false, showRunner = true }: { chat?: boolean; showRunner?: boolean }) {
  const [face, setFace] = useState<"chat" | "terminal">("chat");
  return <WorkspacePanesContext.Provider value={panes}>
    <ShortcutLayer project="demo" screen="workspace" mode="orchestrator" onMode={onMode} onNavigate={onNavigate} onSearch={onSearch} onJump={onJump} />
    <SeatPaneHosts project="demo" seats={[orch, runner]} selectedKey={orch.key} client={client}
      session={{ face, onFace: setFace, chat: chat ? <RightPanel project="demo" seat={orch} orchestrator={orch} chatVisible={face === "chat"} onNavigate={onNavigate} onPickBranch={() => {}} onClose={() => setFace("terminal")} /> : <div>Orchestrator chat</div> }}>
      <div data-v2-pane data-testid="orch"><SeatPane project="demo" seat={orch} interactive /></div>
      {showRunner && <div data-v2-pane data-testid="runner"><SeatPane project="demo" seat={runner} interactive /></div>}
    </SeatPaneHosts>
  </WorkspacePanesContext.Provider>;
}

it("flips the selected session, then the focused runner, and excludes a parked runner", async () => {
  await act(async () => root.render(<SessionPanels />));
  const selectedFace = (name: string) => host.querySelector(`[data-testid="${name}"] [aria-label="Session view"] [aria-pressed="true"]`)?.textContent;
  expect(selectedFace("orch")).toBe("Chat");
  press({ key: "J", metaKey: true, shiftKey: true });
  expect(selectedFace("orch")).toBe("Terminal");
  expect(selectedFace("runner")).toBe("Terminal");
  const chatButton = [...host.querySelectorAll<HTMLButtonElement>('[data-testid="orch"] [aria-label="Session view"] button')].find(b => b.textContent === "Chat");
  act(() => chatButton?.click());
  expect(selectedFace("orch")).toBe("Chat");
  press({ key: "J", metaKey: true, shiftKey: true });
  expect(selectedFace("orch")).toBe("Terminal");
  const input = host.querySelector('[data-testid="runner"] textarea')!;
  act(() => input.dispatchEvent(new FocusEvent("focusin", { bubbles: true })));
  press({ key: "J", metaKey: true, shiftKey: true }, input);
  expect(selectedFace("runner")).toBe("Chat");
  expect(selectedFace("orch")).toBe("Terminal");
  await act(async () => root.render(<SessionPanels showRunner={false} />));
  press({ key: "J", metaKey: true, shiftKey: true });
  expect(selectedFace("orch")).toBe("Chat");
});

it("keeps the real chat reading position across keyboard flips (#16418)", async () => {
  vi.useFakeTimers();
  const turns = Array.from({ length: 80 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", ts: Date.now() - (80 - i) * 1000,
    blocks: [{ kind: "text", text: "published message " + i }] }));
  mockIPC((command, args) => {
    // SAFETY: orchestrator_chat sends a named optional after cursor through Tauri IPC.
    const named = args as { after?: number } | undefined;
    if (command === "orchestrator_chat") return JSON.stringify([named?.after ? [] : turns, [], 80, { model: "", version: "", branch: "main", context: { tokens: null, window: 0, frac: null } }]);
    if (command === "chat_watch") return { current: 80, generation: 1, binding: { project: "demo", machine: "mac", seat: "orchestrator", sessionId: "test", pane: "s1", worktree: "/test" } };
    if (command === "orchestrator_status") return "idle";
    if (command === "sessions_list") return "[]";
    if (command === "handoff_states") return [];
    if (command === "plugin:event|listen") return 1;
    return null;
  });
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) { return this.closest("[inert]") ? 0 : 400; });
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.querySelector(':scope > [data-testid="transcript"]')?.textContent?.includes("published") ? 8000 : 0;
  });
  await act(async () => {
    root.render(<SessionPanels chat showRunner={false} />);
    await vi.advanceTimersByTimeAsync(60);
  });
  const transcript = host.querySelector('[data-testid="transcript"]');
  const viewport = transcript?.parentElement;
  expect(transcript?.textContent).toContain("published message 79");
  if (!viewport) throw new Error("Missing chat viewport");
  act(() => {
    viewport.dispatchEvent(new Event("wheel", { bubbles: true }));
    viewport.scrollTop = 372;
    viewport.dispatchEvent(new Event("scroll"));
  });
  for (let round = 0; round < 3; round++) {
    press({ key: "J", metaKey: true, shiftKey: true });
    expect(viewport.closest("[inert]")).not.toBeNull();
    act(() => { viewport.scrollTop = 0; viewport.dispatchEvent(new Event("scroll")); });
    press({ key: "J", metaKey: true, shiftKey: true });
    expect(viewport.closest("[inert]")).toBeNull();
    expect(viewport.scrollTop).toBe(372);
    expect(host.querySelector('[data-testid="transcript"]')).toBe(transcript);
  }
});
