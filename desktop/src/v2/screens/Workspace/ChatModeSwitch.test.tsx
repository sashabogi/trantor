// @vitest-environment happy-dom
// #14733: the operator's 2.1.53 recording showed the chat column blank (header and composer, no turns) after
// Developer, Mixed, then Orchestrator. The real chat is mounted here; fakes sit at the Tauri IPC and the hub only.
import { act } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { emit } from "@tauri-apps/api/event";
import { setOpenIntent } from "../../shell/openIntent";
import { resetOpenTabs } from "../Code/useTabs";
import { HubClient, type Peer } from "../../../shared/api/client";
import { MODE_KEY, saveMode, type Mode } from "../../shell/shellMode";
import { WorkspaceScreen } from "./index";
import { DEFAULT_PANES, WorkspacePanesContext, type WorkspacePanes } from "./panes";
import { REMEMBER_PROJECT_KEY, sessionFaceKey } from "./chatColumnState";
import { openWorkspaceSeat, takeWorkspaceSeat } from "../../shell/seatIntent";

// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PANES: WorkspacePanes = { ...DEFAULT_PANES, TerminalPane: () => <div data-testid="terminal" />, FileEditor: () => <div data-testid="editor" /> };
const now = Date.now();
const PEERS: Peer[] = [{ session: "orchestrator:trantor", project: "trantor", online: true, lastSeen: now, kind: "agent", llm: "claude" }];
const client = () => new HubClient("http://hub.test", async ({ path }) => {
  if (path.startsWith("/peers")) return { status: 200, body: JSON.stringify({ peers: PEERS.map(peer => ({ ...peer, project, session: "orchestrator:" + project })) }) };
  if (path.startsWith("/review")) return { status: 404, body: JSON.stringify({ error: "no review" }) };
  return { status: 200, body: JSON.stringify({ tasks: [], holds: [], entries: [], messages: [] }) };
});
const TURNS = [
  { role: "user", blocks: [{ kind: "text", text: "Where is the release?" }], ts: now - 60_000 },
  { role: "assistant", blocks: [{ kind: "text", text: "Tagged and published." }], ts: now - 50_000 },
];
const META = { model: "", version: "", branch: "main", context: { tokens: null, window: 0, frac: null } };

let host: HTMLDivElement;
let root: Root;
let mem: Map<string, string>;
let turns: typeof TURNS;
let watches: number;
let paneReads: number;
let answers: unknown[];
let project: string;
beforeEach(() => {
  vi.useFakeTimers();
  turns = TURNS;
  watches = 0;
  paneReads = 0;
  answers = [];
  project = "trantor";
  mem = new Map([[MODE_KEY, "orchestrator"]]);
  vi.stubGlobal("innerWidth", 1440);
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, v); },
    removeItem: (k: string) => { mem.delete(k); }, clear: () => mem.clear(), key: () => null, length: 0,
  });
  mockIPC((command, args) => {
    // SAFETY: mockIPC types args as unknown; orchestrator_chat is invoked with a named `after` cursor.
    const named = (args ?? {}) as { after?: number };
    if (command === "herdr_seats") {
      paneReads++;
      return JSON.stringify([{ project, agent: "orchestrator", surface: "s1", kind: "orch" }]);
    }
    if (command === "ask_target") return "s1";
    if (command === "chat_prompt_answer") { answers.push(args); return null; }
    if (command === "identity_name") return "operator";
    if (command === "orchestrator_chat") return JSON.stringify(named.after ? [[], [], 2, META] : [turns, [], turns.length, META]);
    if (command === "chat_watch") { watches += 1; return { current: 2, generation: watches, binding: { project, machine: "mac", seat: "orchestrator", sessionId: "session-" + watches, pane: "s1", worktree: "/projects/p" } }; }
    if (command === "orchestrator_status") return "idle";
    if (command === "sessions_list") return "[]";
    if (command === "handoff_states") return [];
    if (command === "git_panel") return JSON.stringify({ branch: "main", upstream: null, ahead: 0, behind: 0, status: [], counts: [], log: [] });
    if (command === "project_files") return "[]";
    if (command === "problems_checks") return "[]";
    return null;
  }, { shouldMockEvents: true });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  resetOpenTabs();
  vi.clearAllTimers();
  vi.useRealTimers();
  host.remove(); clearMocks(); vi.unstubAllGlobals(); vi.restoreAllMocks();
});

const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const mount = async () => {
  await act(async () => {
    root.render(<WorkspacePanesContext.Provider value={PANES}><WorkspaceScreen client={client()} project={project} onNavigate={() => {}} /></WorkspacePanesContext.Provider>);
    await vi.advanceTimersByTimeAsync(30);
    await vi.advanceTimersByTimeAsync(30);
  });
};
const setMode = async (mode: Mode) => { await act(async () => { saveMode(mode); }); };
const settleMode = (mode: Mode) => {
  flushSync(() => saveMode(mode));
  vi.advanceTimersByTime(180);
};
const panel = () => host.querySelector('section[aria-label="Project panel"]');
const transcriptText = () => panel()?.querySelector('[data-testid="transcript"]')?.textContent ?? "";

/** The chat shows its turns and nothing above it hides the column. */
function expectChatShown() {
  const section = panel();
  expect(section).not.toBeNull();
  for (let n: Element | null = section; n && n !== host; n = n.parentElement) {
    expect(n.classList.contains("hidden")).toBe(false);
    expect(n.hasAttribute("inert")).toBe(false);
  }
  expect(host.querySelector('[data-agent-slot="__orchestrator__"]')?.contains(section ?? null)).toBe(true);
  expect(transcriptText()).toContain("Where is the release?");
  expect(transcriptText()).toContain("Tagged and published.");
}

describe("the session chat across mode switches (#14733)", () => {
  it.each([true, false])("answers the same question after polling and moving the session (file open: %s)", async fileOpen => {
    await mount();
    const questions = [{ header: "Crew seats", question: "How many seats?", multiSelect: false,
      options: ["One", "Two", "Three"].map(label => ({ label, description: "" })) }];
    const ask = { project, session_id: "session-1", tool_use_id: "toolu_crew", ts: 11,
      kind: "AskUserQuestion", visible: true, open: true, questions };
    await act(async () => {
      await emit("orch-status", { project, generation: 1, pane: "s1", status: "working" });
      await emit("orch-ask", ask);
    });
    const center = host.querySelector('[data-region="center"]');
    const card = center?.querySelector('[data-testid="ask-card"]');
    expect(card?.textContent).toContain("How many seats?");
    const before = paneReads;
    await advance(12_000);
    expect(paneReads).toBeGreaterThan(before);
    await act(async () => { await emit("orch-ask", structuredClone(ask)); });
    await act(async () => { setOpenIntent(project, { kind: "file", path: "README.md" }); });
    const right = host.querySelector('[aria-label="Session column"]');
    expect(right?.querySelector('[data-testid="ask-card"]')).toBe(card);
    if (!fileOpen) {
      await act(async () => { center?.querySelector<HTMLButtonElement>('[aria-label="Close README.md"]')?.click(); });
      expect(center?.querySelector('[data-testid="ask-card"]')).toBe(card);
    }
    const pick = [...(card?.querySelectorAll("button") ?? [])].find(b => b.textContent === "Two");
    expect(pick?.disabled).toBe(false);
    await act(async () => { pick?.click(); });
    expect(watches).toBe(1);
    expect(answers).toEqual([{ request: { generation: 1, sessionId: "session-1", project, toolId: "toolu_crew",
      ts: 11, questions, answers: [{ picks: [1], other: null }] } }]);
  });

  it.each([false, true])("opens the orchestrator Terminal for a blocked wake (queued before mount: %s)", async beforeMount => {
    mem.set(REMEMBER_PROJECT_KEY, "false");
    if (beforeMount) openWorkspaceSeat(project, "__orchestrator__", "terminal");
    await mount();
    if (!beforeMount) {
      expectChatShown();
      await act(async () => { openWorkspaceSeat(project, "__orchestrator__", "terminal"); });
    }
    const terminal = host.querySelector('[data-agent-slot="__orchestrator__"] [data-testid="terminal"]');
    expect(terminal).not.toBeNull();
    expect(terminal?.closest("[inert], .hidden")).toBeNull();
    expect(panel()?.closest("[inert]")).not.toBeNull();
    expect(takeWorkspaceSeat(project)).toBeNull();
  });

  it("shows its turns after Orchestrator, Developer, Mixed, Orchestrator ten times over, on one mounted chat", async () => {
    await mount();
    expectChatShown();
    const transcript = panel()?.querySelector('[data-testid="transcript"]');
    act(() => {
      for (let round = 0; round < 10; round++) {
        for (const mode of ["developer", "mixed", "orchestrator"] as const) {
          settleMode(mode);
          expectChatShown();
        }
      }
    });
    expect(panel()?.querySelector('[data-testid="transcript"]')).toBe(transcript);
    expect(watches).toBe(1);
  });

  it("fades only the documents while a switch settles, never the chat column", async () => {
    await mount();
    await setMode("developer");
    const center = host.querySelector('[data-slot="documents"]');
    expect(center?.hasAttribute("data-settling")).toBe(true);
    for (let n = panel(); n && n !== host; n = n.parentElement) expect(n.hasAttribute("data-settling")).toBe(false);
    await advance(179);
    expect(center?.hasAttribute("data-settling")).toBe(true);
    await advance(1);
    expect(center?.hasAttribute("data-settling")).toBe(false);
  });

  it("keeps a pinned transcript on its foot once the switch settles and the column re-measures", async () => {
    await mount();
    const scroller = panel()?.querySelector<HTMLElement>('[data-testid="transcript"]')?.parentElement;
    expect(scroller).toBeTruthy();
    if (!scroller) return;
    let top = 0;
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => 1800 });
    Object.defineProperty(scroller, "clientHeight", { configurable: true, get: () => 400 });
    Object.defineProperty(scroller, "scrollTop", { configurable: true, get: () => top, set: (v: number) => { top = v; } });
    act(() => {
      for (const mode of ["developer", "mixed", "orchestrator"] as const) {
        top = 0;
        settleMode(mode);
        if (mode !== "mixed") expect(top).toBe(1800);
      }
    });
  });

  it("restores the project's Terminal face and remembers a flip back to Chat", async () => {
    mem.set(sessionFaceKey("trantor"), "terminal");
    await mount();
    expect(panel()?.closest("[inert]")).not.toBeNull();
    const terminal = host.querySelector('[data-agent-slot="__orchestrator__"] [data-testid="terminal"]');
    expect(terminal?.closest("[inert]")).toBeNull();
    const chat = [...host.querySelectorAll('[aria-label="Session view"] button')].find(button => button.textContent === "Chat");
    await act(async () => { if (chat instanceof HTMLElement) chat.click(); });
    expect(mem.get(sessionFaceKey("trantor"))).toBe("chat");
    expectChatShown();
    expect(terminal?.isConnected).toBe(true);
    expect(terminal?.closest("[inert].invisible")).not.toBeNull();
    expect(terminal?.closest("[hidden], .hidden")).toBeNull();
  });

  it("memory off opens the default Chat face instead of the stored Terminal face", async () => {
    mem.set(sessionFaceKey("trantor"), "terminal");
    mem.set(REMEMBER_PROJECT_KEY, "false");
    await mount();
    expectChatShown();
  });
});

describe("orchestrator reading position (#16418)", () => {
  const viewport = () => {
    const el = panel()?.querySelector<HTMLElement>('[data-testid="transcript"]')?.parentElement;
    if (!el) throw new Error("missing chat viewport");
    return el;
  };
  const scroll = (top: number) => act(() => {
    if (!viewport().closest("[inert]")) viewport().dispatchEvent(new Event("wheel", { bubbles: true }));
    viewport().scrollTop = top;
    viewport().dispatchEvent(new Event("scroll"));
  });
  const switchTo = async (name: string) => {
    project = name;
    await mount();
  };
  const reopen = async () => {
    await act(async () => root.unmount());
    root = createRoot(host);
    await mount();
  };
  let height: number;
  let resized: Map<Element, () => void>;
  beforeEach(() => {
    height = 1800;
    resized = new Map();
    vi.stubGlobal("ResizeObserver", class extends ResizeObserver {
      constructor(private notify: ResizeObserverCallback) { super(notify); }
      observe(target: Element) { resized.set(target, () => this.notify([], this)); }
    });
    // happy-dom has no layout. Only the loaded transcript overflows, and hidden faces have no box.
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.closest("[inert]") ? 0 : 400;
    });
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.querySelector(':scope > [data-testid="transcript"]')?.textContent?.includes("published") ? height : 0;
    });
  });

  it("pins after async history loads, including a fresh mount after handoff", async () => {
    await mount();
    expect(viewport().scrollTop).toBeGreaterThanOrEqual(1400);
    await reopen();
    expect(viewport().scrollTop).toBeGreaterThanOrEqual(1400);
  });

  it("restores separate offsets across projects and relaunch, and forgets them on Latest", async () => {
    await mount();
    scroll(175);
    scroll(315);
    await reopen();
    expect(viewport().scrollTop).toBe(315);
    await switchTo("other");
    scroll(0);
    await switchTo("trantor");
    expect(viewport().scrollTop).toBe(315);
    const latest = panel()?.querySelector<HTMLButtonElement>('[data-testid="latest-pill"]');
    expect(latest?.textContent).toBe("Latest");
    act(() => latest?.click());
    await switchTo("other");
    expect(viewport().scrollTop).toBe(0);
    expect(panel()?.querySelector('[data-testid="latest-pill"]')).toBeTruthy();
    await switchTo("trantor");
    expect(viewport().scrollTop).toBeGreaterThanOrEqual(1400);
  });

  it.each([null, 372])("restores %s across three face flips without a resize notification", async top => {
    turns = Array.from({ length: 80 }, (_, i) => ({
      ...TURNS[i % 2], ts: now - (80 - i) * 1000,
      blocks: [{ kind: "text", text: "published message " + i }],
    }));
    height = 8000;
    await mount();
    expect(transcriptText()).toContain("published message 79");
    const flip = (label: string) => act(() => {
      const buttons = host.querySelectorAll<HTMLButtonElement>('[aria-label="Session view"] button');
      const button = [...buttons].find(b => b.textContent === label);
      if (!button) throw new Error("missing face " + label);
      button.click();
    });
    if (top !== null) scroll(top);
    const saved = mem.get("trantor.chat.scroll.trantor");
    for (let round = 0; round < 3; round++) {
      flip("Terminal");
      expect(viewport().closest("[inert]")).toBeTruthy();
      // A queued scroll can arrive with the old box dimensions while the face is inert.
      if (round > 0) Object.defineProperty(viewport(), "clientHeight", { configurable: true, value: 400 });
      scroll(0);
      Reflect.deleteProperty(viewport(), "clientHeight");
      expect(mem.get("trantor.chat.scroll.trantor")).toBe(saved);
      flip("Chat");
      expect(viewport().closest("[inert]")).toBeNull();
      if (top === null) expect(viewport().scrollTop).toBeGreaterThanOrEqual(height - 400);
      else expect(viewport().scrollTop).toBe(top);
    }
  });

  it("ignores hidden scroll events and restores the position on Terminal to Chat", async () => {
    await mount();
    const face = (label: string) => act(() => {
      const buttons = host.querySelectorAll<HTMLButtonElement>('[aria-label="Session view"] button');
      [...buttons].find(b => b.textContent === label)?.click();
    });
    const content = viewport().querySelector('[data-testid="transcript"]');
    if (!content) throw new Error("missing transcript");
    height = 2600;
    act(() => resized.get(content)?.());
    expect(viewport().scrollTop).toBeGreaterThanOrEqual(2200);
    face("Terminal");
    scroll(0);
    face("Chat");
    act(() => resized.get(viewport())?.());
    expect(viewport().scrollTop).toBeGreaterThanOrEqual(2200);
    scroll(372);
    face("Terminal");
    expect(viewport().closest("[inert]")).toBeTruthy();
    scroll(0);
    face("Chat");
    act(() => resized.get(viewport())?.());
    expect(viewport().scrollTop).toBe(372);
  });
});
