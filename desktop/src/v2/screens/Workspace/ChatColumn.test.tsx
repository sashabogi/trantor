// @vitest-environment happy-dom
// #13987 drill: the Session column resizes and folds to a rail. Chat keeps its own header.
// Fakes sit at the Tauri IPC and the hub transport only; the terminal is injected through panes.tsx like Workspace.test does.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { HubClient } from "../../../shared/api/client";
import { WorkspaceScreen } from "./index";
import { RightPanel } from "./RightPanel";
import { DEFAULT_PANES, WorkspacePanesContext } from "./panes";
import { FILES_OPEN_KEY, OPEN_KEY, reviewTargetKey } from "./chatColumnState";
import { LEGACY_KEYS, sizeKey } from "./layoutState";
import { getCommands } from "../../shell/commands";
import { takeOpenIntent } from "../../shell/openIntent";
import { getPanelSlot, togglePanel } from "../../shell/panelSlots";
import type { SeatView } from "./seatModel";

// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The top bar's right toggle drives the session through the panel slot. Chat has its own More menu.
const PANES = { ...DEFAULT_PANES, TerminalPane: () => <div data-testid="terminal" />, RightPanel: () => <section aria-label="Project panel" /> };
const client = () => new HubClient("http://hub.test", async () => ({ status: 200, body: JSON.stringify({ peers: [], tasks: [], holds: [] }) }));

// Live Chat reads branch metadata only after chat_watch binds the selected seat.
function chatWatch(seat: string) {
  const orch = seat === "orchestrator";
  return {
    current: 0, generation: orch ? 1 : 2,
    binding: {
      project: "trantor", machine: "mac", seat, sessionId: `session-${seat}`,
      pane: orch ? "s1" : "s2", worktree: orch ? "/projects/trantor" : `/worktrees/${seat}`,
    },
  };
}

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  const mem = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, v); },
    removeItem: (k: string) => { mem.delete(k); }, clear: () => mem.clear(), key: () => null, length: 0,
  });
  mockIPC((command, args) => {
    if (command === "herdr_seats") return "[]";
    if (command === "identity_name") return "operator";
    if (command === "handoff_states") return [];
    if (command === "sessions_list") return "[]";
    if (command === "chat_watch" && args && "seat" in args && (args.seat === "orchestrator" || args.seat === "codex-8")) return chatWatch(args.seat);
    // #14630: the chat's branch, so the header's chip renders; no turns, just the session meta.
    if (command === "orchestrator_chat") return JSON.stringify([[], [], 0, { model: "", version: "", branch: "wave7", context: { tokens: null, window: 0, frac: null } }]);
    if (command === "plugin:event|listen") return 1;
    return null;
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  // Chat's event listeners unlisten through the Tauri bridge a tick after unmount; keep it alive until then.
  await act(async () => { await new Promise(r => setTimeout(r, 5)); });
  host.remove(); clearMocks(); vi.unstubAllGlobals();
});

const mountScreen = async () => {
  // An open review puts the session on the right in Orchestrator mode.
  localStorage.setItem(reviewTargetKey("trantor"), JSON.stringify({ kind: "diff", scope: null, path: "a.ts" }));
  await act(async () => { root.render(<WorkspacePanesContext.Provider value={PANES}><WorkspaceScreen client={client()} project="trantor" onNavigate={() => {}} /></WorkspacePanesContext.Provider>); });
  await act(async () => { await new Promise(r => setTimeout(r, 20)); });
};
const handle = () => host.querySelector<HTMLElement>('[role="separator"][aria-label="Resize session"]');
const column = () => host.querySelector<HTMLElement>('aside[aria-label="Session column"]');
const widthNow = () => Number(handle()?.getAttribute("aria-valuenow"));
const click = (el: Element | null) => act(async () => { if (el instanceof HTMLElement) el.click(); });
const byLabel = (label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
const pointer = (type: string, clientX: number, target: EventTarget) => act(async () => {
  target.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX }));
});
const key = (k: string) => act(async () => { handle()?.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true })); });
const resize = (width: number) => act(async () => { vi.stubGlobal("innerWidth", width); window.dispatchEvent(new Event("resize")); });
const drag = async (from: number, to: number) => {
  const h = handle();
  if (!h) throw new Error("no resize handle");
  await pointer("pointerdown", from, h);
  await pointer("pointermove", to, window);
  await pointer("pointerup", to, window);
};

describe("resizing", () => {
  // #14618: a 1024px window in Orchestrator mode: files are a 40px rail, so chat may take 1000 - 360 - 40 = 600.
  beforeEach(() => { vi.stubGlobal("innerWidth", 1024); localStorage.setItem(FILES_OPEN_KEY, "false"); });

  it("is a focusable vertical separator with its range", async () => {
    await mountScreen();
    const h = handle();
    expect(h?.getAttribute("aria-orientation")).toBe("vertical");
    expect(h?.tabIndex).toBe(0);
    expect(widthNow()).toBe(340);
    expect(h?.getAttribute("aria-valuemin")).toBe("320");
    expect(h?.getAttribute("aria-valuemax")).toBe("600");
  });

  it("dragging left widens it and the width persists for this project and layout", async () => {
    await mountScreen();
    await drag(600, 500);
    expect(widthNow()).toBe(440);
    expect(column()?.style.width).toBe("440px");
    expect(localStorage.getItem(sizeKey("orchestrator", "trantor", "chat"))).toBe("440");
    expect(localStorage.getItem(sizeKey("developer", "trantor", "chat"))).toBeNull();
  });

  it("arrow keys move it 16px and double-click resets", async () => {
    await mountScreen();
    await key("ArrowLeft");
    expect(widthNow()).toBe(356);
    await key("ArrowRight");
    await key("ArrowRight");
    expect(widthNow()).toBe(324);
    await act(async () => { handle()?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); });
    expect(widthNow()).toBe(340);
    expect(localStorage.getItem(sizeKey("orchestrator", "trantor", "chat"))).toBe("340");
  });

  it("clamps to the minimum and to the room the centre's 360px leaves", async () => {
    await mountScreen();
    await drag(100, 900);
    expect(widthNow()).toBe(320);
    await drag(900, 0);
    expect(widthNow()).toBe(600);
  });

  it("reads the saved width on mount", async () => {
    localStorage.setItem(sizeKey("orchestrator", "trantor", "chat"), "470");
    await mountScreen();
    expect(widthNow()).toBe(470);
  });

  it("a smaller window clamps the width without overwriting the saved one, and a bigger one restores it", async () => {
    localStorage.setItem(sizeKey("orchestrator", "trantor", "chat"), "560");
    await mountScreen();
    expect(widthNow()).toBe(560);
    await resize(900);
    expect(widthNow()).toBe(476);
    expect(localStorage.getItem(sizeKey("orchestrator", "trantor", "chat"))).toBe("560");
    await resize(1024);
    expect(widthNow()).toBe(560);
  });

  it("Reset layout in the command palette puts this project and layout back to the defaults", async () => {
    localStorage.setItem(sizeKey("orchestrator", "trantor", "chat"), "520");
    localStorage.setItem(sizeKey("developer", "trantor", "chat"), "500");
    await mountScreen();
    expect(widthNow()).toBe(520);
    const reset = getCommands().find(c => c.id === "view.resetLayout");
    expect(reset?.title).toBe("Reset layout");
    await act(async () => { reset?.run(); });
    expect(widthNow()).toBe(340);
    expect(localStorage.getItem(sizeKey("orchestrator", "trantor", "chat"))).toBe("340");
    expect(localStorage.getItem(sizeKey("developer", "trantor", "chat"))).toBe("500");
  });

  it("migrates the old global width once and never over a saved per-project one", async () => {
    localStorage.setItem(LEGACY_KEYS.chat, "470");
    await mountScreen();
    expect(widthNow()).toBe(470);
    expect(localStorage.getItem(sizeKey("orchestrator", "trantor", "chat"))).toBe("470");
  });
});

describe("narrow windows (#14618)", () => {
  // 860px workspace: under 180 + 360 + 320 + 24 = 884, so both side columns become drawers.
  beforeEach(() => { vi.stubGlobal("innerWidth", 860); });
  const drawer = () => host.querySelector<HTMLElement>('aside[aria-label="Session drawer"]');

  it("docks the session as a rail and opens it as an overlay drawer from the rail and the top-bar toggle", async () => {
    await mountScreen();
    expect(column()).toBeNull();
    expect(host.querySelector('aside[aria-label="Session rail"]')).not.toBeNull();
    expect(host.querySelector('aside[aria-label="Files rail"]')).not.toBeNull();
    expect(getPanelSlot("right")?.open).toBe(false);
    await click(byLabel("Open session"));
    expect(drawer()).not.toBeNull();
    expect(drawer()?.className).toContain("absolute");
    expect(drawer()?.style.width).toBe("340px");
    expect(getPanelSlot("right")?.open).toBe(true);
    await act(async () => { togglePanel("right"); });
    expect(drawer()).toBeNull();
    expect(localStorage.getItem(OPEN_KEY)).toBeNull();
  });

  it("Esc closes the drawer, and a roomy window restores the docked column", async () => {
    await mountScreen();
    await click(byLabel("Open session"));
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    expect(drawer()).toBeNull();
    await click(byLabel("Open session"));
    await resize(1024);
    expect(drawer()).toBeNull();
    expect(column()).not.toBeNull();
    expect(widthNow()).toBe(340);
  });
});

describe("panes as panels (#14250)", () => {
  it("the Session column is its own panel and its splitter fills the gap on its left", async () => {
    await mountScreen();
    const col = column();
    expect(col?.className).not.toContain("border-l");
    const pane = col?.firstElementChild;
    expect(pane?.className).toContain("rounded-lg");
    expect(pane?.className).not.toContain("border-[var(--v2-edge)]");
    expect(pane?.className).toContain("bg-[var(--v2-panel)]");
    expect(pane?.className).toContain("overflow-hidden");
    expect(handle()?.className).toContain("-left-[6px]");
  });

  it("the closed rail is a rounded panel, not a border-l strip", async () => {
    localStorage.setItem(OPEN_KEY, "false");
    await mountScreen();
    const rail = host.querySelector('aside[aria-label="Session rail"]');
    expect(rail?.className).toContain("rounded-lg");
    expect(rail?.className).not.toContain("border-[var(--v2-edge)]");
    expect(rail?.className).not.toContain("border-l");
  });
});

describe("collapsing", () => {
  it("closes to a rail from the top bar's right toggle, reopens at the same width, and remembers", async () => {
    vi.stubGlobal("innerWidth", 1400);
    await mountScreen();
    await drag(600, 520);
    expect(getPanelSlot("right")?.open).toBe(true);
    await act(async () => { togglePanel("right"); });
    expect(column()).toBeNull();
    expect(host.querySelector('aside[aria-label="Session rail"]')).not.toBeNull();
    expect(localStorage.getItem(OPEN_KEY)).toBe("false");
    expect(getPanelSlot("right")?.open).toBe(false);
    await click(byLabel("Open session"));
    expect(widthNow()).toBe(420);
    expect(localStorage.getItem(OPEN_KEY)).toBe("true");
  });

  it("stays a rail when it was saved closed", async () => {
    localStorage.setItem(OPEN_KEY, "false");
    await mountScreen();
    expect(byLabel("Open session")).not.toBeNull();
  });
});

describe("header", () => {
  const mountPanel = async (onPickBranch: (seat: string | null) => void = () => {}, onClose = () => {}) => {
    await act(async () => { root.render(<RightPanel project="trantor" seat={undefined} orchestrator={undefined} onPickBranch={onPickBranch} onNavigate={() => {}} onClose={onClose} />); });
    await act(async () => { await new Promise(r => setTimeout(r, 20)); });
  };

  it("has icon buttons, no Files button, no Git button, no close X and no tablist", async () => {
    await mountPanel();
    expect(host.querySelector('[role="tablist"]')).toBeNull();
    expect(byLabel("Files")).toBeNull();
    for (const l of ["New chat", "Sessions", "More"]) {
      const b = byLabel(l);
      expect(b, l).not.toBeNull();
      expect(b?.title, l).not.toBe("");
    }
    expect(byLabel("Git")).toBeNull();
    expect(host.querySelector("button[title='Open source control']")).toBeNull();
    expect(byLabel("Close chat")).toBeNull();
    expect(byLabel("New chat")?.disabled).toBe(false);
  });

  it("opens Sessions as a sheet over the chat and Back returns to it", async () => {
    await mountPanel();
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    await click(byLabel("Sessions"));
    expect(host.querySelector('[role="dialog"][aria-label="Sessions"]')).not.toBeNull();
    expect(host.querySelector("[data-v2-chat]")).not.toBeNull();
    await click(byLabel("Back to chat"));
    expect(host.querySelector('[role="dialog"]')).toBeNull();
  });

  it("the branch chip selects the selected crew seat's row, no intent, no navigation (#14630)", async () => {
    const nav: string[] = [];
    const picks: (string | null)[] = [];
    const target = { key: "codex-8", label: "codex-8", agent: "codex-8", brand: "codex", session: "codex-8:trantor", online: true, isOrchestrator: false };
    const seat: SeatView = { ...target, presence: "working", words: "working", target };
    await act(async () => { root.render(<RightPanel project="trantor" seat={seat} orchestrator={undefined} onPickBranch={s => picks.push(s)} onNavigate={s => { nav.push(s); }} onClose={() => {}} />); });
    await act(async () => { await new Promise(r => setTimeout(r, 20)); });
    const chip = host.querySelector<HTMLButtonElement>("button[title^=\"Select this chat's branch\"]");
    expect(chip?.textContent).toContain("on wave7");
    await click(chip);
    expect(picks).toEqual(["codex-8"]);
    expect(nav).toEqual([]);
    expect(takeOpenIntent("trantor")).toBeUndefined();
  });

  it("the branch chip with no crew seat selected targets the project checkout", async () => {
    const picks: (string | null)[] = [];
    await mountPanel(s => picks.push(s));
    await click(host.querySelector<HTMLButtonElement>("button[title^=\"Select this chat's branch\"]"));
    expect(picks).toEqual([null]);
  });

  it("New chat is a menu whose hand off item invokes the classic handoff_now after a confirm", async () => {
    const calls: unknown[] = [];
    mockIPC((command, args) => {
      if (command === "handoff_now") { calls.push(args); return "ok"; }
      if (command === "plugin:event|listen") return 1;
      if (command === "handoff_states") return [];
      return command === "sessions_list" || command === "herdr_seats" ? "[]" : null;
    });
    await mountPanel();
    await click(byLabel("New chat"));
    const item = () => [...host.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(i => /hand off/i.test(i.textContent ?? "")) ?? null;
    expect(item()?.textContent).toContain("Writes a recap, opens a fresh session that takes over");
    expect([...host.querySelectorAll('[role="menuitem"]')].some(i => i.textContent?.includes("clear"))).toBe(false);
    await click(item());
    expect(calls).toEqual([]);
    await click(item());
    await act(async () => { await new Promise(r => setTimeout(r, 20)); });
    expect(calls).toEqual([{ project: "trantor", reason: "clicked" }]);
  });

  it("the menu closes the chat", async () => {
    let closed = 0;
    await mountPanel(() => {}, () => { closed += 1; });
    await click(byLabel("More"));
    await click([...host.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(i => i.textContent === "Close chat") ?? null);
    expect(closed).toBe(1);
  });
});

// #14630: the header's branch chip selects that chat's session row under Branches and seats and
// opens the left column on it. Real RightPanel (so the chip is the production one); the hub and
// IPC faked at the boundaries only.
describe("branch chip into the left column (#14630)", () => {
  // The hosted orchestrator pane that puts the orchestrator seat in the strip.
  const ORCH = JSON.stringify([{ project: "trantor", agent: "MacBook-Example", surface: "s1", kind: "orch", status: "working" }]);
  const CHAT = JSON.stringify([[], [], 0, { model: "", version: "", branch: "wave7", context: { tokens: null, window: 0, frac: null } }]);
  const PANEL = (agent: string | undefined) =>
    JSON.stringify({ branch: agent ? `seat/${agent}` : "wave7", upstream: null, ahead: agent ? 2 : 0, behind: null, status: [], counts: [], log: [] });
  const realPanes = { ...DEFAULT_PANES, TerminalPane: () => <div data-testid="terminal" /> };
  const client = () => new HubClient("http://hub.test", async () => ({
    status: 200, body: JSON.stringify({ peers: [
      { session: "codex-8:trantor", project: "trantor", online: true, lastSeen: Date.now(), status: "working", kind: "agent", llm: "codex" },
      { session: "MacBook-Example:trantor", project: "trantor", online: true, lastSeen: Date.now() },
    ], tasks: [], holds: [] }),
  }));
  beforeEach(() => {
    mockIPC((command, args) => {
      if (command === "herdr_seats") return ORCH;
      if (command === "identity_name") return "operator";
      if (command === "handoff_states") return [];
      if (command === "sessions_list") return "[]";
      if (command === "chat_watch" && args && "seat" in args && (args.seat === "orchestrator" || args.seat === "codex-8")) return chatWatch(args.seat);
      if (command === "orchestrator_chat") return CHAT;
      if (command === "git_panel") {
        // SAFETY: mockIPC hands args as unknown; git_panel arrives as { project, agent } for a seat, { project, scope: "project" } otherwise.
        return PANEL((args as { agent?: string }).agent);
      }
      if (command === "plugin:event|listen") return 1;
      return null;
    });
  });

  const mountReal = async () => {
    await act(async () => { root.render(<WorkspacePanesContext.Provider value={realPanes}><WorkspaceScreen client={client()} project="trantor" onNavigate={() => {}} /></WorkspacePanesContext.Provider>); });
    await act(async () => { await new Promise(r => setTimeout(r, 20)); });
    await act(async () => { await new Promise(r => setTimeout(r, 20)); });
  };
  const chip = () => host.querySelector<HTMLButtonElement>("button[title^=\"Select this chat's branch\"]");
  const seatTab = () => [...host.querySelectorAll('[role="tab"]')].find(b => (b.getAttribute("aria-label") ?? "").includes("codex-8")) ?? null;

  it("the orchestrator chat's chip opens the left column with the main checkout's row selected", async () => {
    localStorage.setItem(FILES_OPEN_KEY, "false");
    await mountReal();
    expect(chip()?.textContent).toContain("on wave7");
    expect(host.querySelector('aside[aria-label="Source control"]')).toBeNull();
    expect(host.querySelector('[data-section-body="branches"]')).toBeNull();
    await click(chip());
    expect(host.querySelector('aside[aria-label="Source control"]')).not.toBeNull();
    expect(host.querySelector('[data-section-body="branches"]')).not.toBeNull();
    expect(host.querySelector('[data-scope-row="main"]')?.getAttribute("aria-pressed")).toBe("true");
    expect(host.querySelector('[data-scope-row="codex-8"]')?.getAttribute("aria-pressed")).toBe("false");
    expect(localStorage.getItem("trantor.v2.scm.branches")).toBe("true");
  });

  it("the orchestrator chip stays scoped to the checkout beside a crew seat in Split", async () => {
    await mountReal();
    await click(seatTab());
    expect(chip()?.closest("[data-agent-parking]")).toBeTruthy();
    await click(host.querySelector('[title^="Split:"]'));
    expect(chip()?.closest('[data-agent-slot="__orchestrator__"]')).toBeTruthy();
    await click(chip());
    expect(host.querySelector('aside[aria-label="Source control"]')).not.toBeNull();
    expect(host.querySelector('[data-section-body="branches"]')).not.toBeNull();
    expect(host.querySelector('[data-scope-row="codex-8"]')?.getAttribute("aria-pressed")).toBe("false");
    expect(host.querySelector('[data-scope-row="main"]')?.getAttribute("aria-pressed")).toBe("true");
  });
});
