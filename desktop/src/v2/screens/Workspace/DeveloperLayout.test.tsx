// @vitest-environment happy-dom
// #14619: Developer rearranges the Workspace into the IDE layout and the Code lens is gone. Every
// intent that once opened Code lands here; a mode switch keeps documents and the chat in place.
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { TerminalPane, DEFAULT_TERMINAL_DEPS } from "../../../features/workspace/TerminalPane";
import { makeTerminalDouble } from "../../../features/workspace/terminalDouble";
import { togglePanel } from "../../shell/panelSlots";
import { sendBottomPanel } from "../../ui/BottomPanel/state";
import { HubClient, type Peer } from "../../../shared/api/client";
import { LENS_SCREENS, screenOf } from "../../routes";
import { getCommands } from "../../shell/commands";
import { runSavedPrompt, takeSavedPrompt } from "../../shell/savedPromptIntent";
import { clearGraphBack, currentGraphBack, setGraphBack } from "../../shell/graphBack";
import { setOpenIntent, takeOpenIntent } from "../../shell/openIntent";
import { MODE_CONFIG, MODE_KEY, saveMode } from "../../shell/shellMode";
import { expandedKey } from "../../ui/useExplorerData";
import type { FileEditorProps } from "../Code/FileEditor";
import { resetOpenTabs } from "../Code/useTabs";
import { FilePreview } from "../Code/FilePreview";
import { WorkspaceScreen } from "./index";
import { DEFAULT_PANES, WorkspacePanesContext, type WorkspacePanes } from "./panes";
import { REVIEWS_RIGHT_KEY } from "./chatColumnState";

// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** A chat stand-in with a draft of its own: it keeps the words only while it stays mounted. */
function DraftChat({ chatVisible }: { chatVisible?: boolean }) {
  const [text, setText] = useState("");
  return <section aria-label="Project panel" data-chat-visible={chatVisible}><textarea aria-label="Chat draft" value={text} onChange={e => setText(e.target.value)} /></section>;
}
/** An editor stand-in: its text lives in the mounted component, like a live Monaco model and its undo. */
function FakeEditor({ path, onDirty }: FileEditorProps) {
  const [text, setText] = useState("hello");
  return <textarea aria-label={`Editor ${path}`} value={text} onChange={e => { setText(e.target.value); onDirty?.(e.target.value !== "hello"); }} />;
}
const PANES: WorkspacePanes = { ...DEFAULT_PANES, TerminalPane: ({ agent, interactive }) => <div data-testid="terminal" data-agent={agent} data-interactive={interactive} />, RightPanel: DraftChat, FileEditor: FakeEditor };

const now = Date.now();
const PEERS: Peer[] = [
  { session: "codex-8:trantor", project: "trantor", online: true, lastSeen: now, status: "working", kind: "agent", llm: "codex" },
];
const client = () => new HubClient("http://hub.test", async ({ path }) => {
  if (path.startsWith("/review?")) return { status: 404, body: JSON.stringify({ error: "no review" }) };
  if (path.startsWith("/peers")) return { status: 200, body: JSON.stringify({ peers: PEERS }) };
  return { status: 200, body: JSON.stringify({ tasks: [], holds: [], entries: [], messages: [] }) };
});
const CHECKOUT = {
  branch: "main", upstream: "origin/main", ahead: 0, behind: 0,
  status: [{ path: "bin/a.mjs", x: " ", y: "M" }], counts: [{ path: "bin/a.mjs", plus: 4, minus: 1 }],
  log: [{ sha: "fedcba9", author: "orchestrator", when: "5 minutes ago", subject: "#13988 Land the checkout panel" }],
};
const SHOW = {
  sha: "fedcba9000000000000000000000000000000000", truncated: false,
  files: [{ path: "src/landed.ts", status: "M", plus: 1, minus: 1 }],
  patch: "diff --git a/src/landed.ts b/src/landed.ts\n--- a/src/landed.ts\n+++ b/src/landed.ts\n@@ -1,1 +1,1 @@\n-before\n+after landing\n",
};
const ROOTS = JSON.stringify([{ name: "README.md", path: "README.md", dir: false }]);

let host: HTMLDivElement;
let root: Root;
let calls: string[];
let mem: Map<string, string>;
let attached: string[];
let detached: number[];
let written: { sub: number; data: string }[];
beforeEach(() => {
  calls = [];
  attached = [];
  detached = [];
  written = [];
  mem = new Map([["trantor.browser.defaultMode", "column"], [MODE_KEY, "developer"], ["trantor.v2.workspace.filesOpen", "true"]]);
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, v); },
    removeItem: (k: string) => { mem.delete(k); }, clear: () => mem.clear(), key: () => null, length: 0,
  });
  mockIPC((command, args) => {
    calls.push(command);
    // SAFETY: mockIPC types args as unknown; the git commands are invoked with an object of named args.
    const named = (args ?? {}) as { path?: string; side?: string; target: string; sub: number; data: string };
    if (command === "term_attach") { attached.push(named.target); return attached.length; }
    if (command === "term_detach") { detached.push(named.sub); return null; }
    if (command === "term_write") { written.push({ sub: named.sub, data: named.data }); return "1"; }
    if (command === "problems_checks") return "[]";
    if (command === "herdr_seats") return JSON.stringify([{ project: "trantor", agent: "orchestrator", kind: "orch", surface: "s1" }]);
    if (command === "identity_name") return "operator";
    if (command === "project_files") return ROOTS;
    if (command === "read_file") return JSON.stringify({ text: "hello", truncated: false, bytes: 5 });
    if (command === "git_panel") return JSON.stringify(CHECKOUT);
    if (command === "git_show") return JSON.stringify(SHOW);
    if (command === "file_diff" && named.side === "staged") return "";
    if (command === "file_diff") return `diff --git a/${named.path} b/${named.path}\n--- a/${named.path}\n+++ b/${named.path}\n@@ -1,1 +1,1 @@\n-old\n+new\n`;
    if (command === "text_search") return JSON.stringify({ files: [], truncated: false });
    if (command === "plugin:event|listen") return 1;
    return null;
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount()); host.remove(); clearMocks(); vi.unstubAllGlobals();
  takeOpenIntent("trantor"); resetOpenTabs(); clearGraphBack();
});

const mount = async (onNavigate: (s: string) => void = () => undefined, panes = PANES) => {
  await act(async () => {
    root.render(<WorkspacePanesContext.Provider value={panes}><WorkspaceScreen client={client()} project="trantor" onNavigate={onNavigate} /></WorkspacePanesContext.Provider>);
  });
};
const docTabs = () => [...host.querySelectorAll('[role="tablist"][aria-label="Open documents"] [role="tab"]')].map(t => t.id.replace(/^doc-tab-/, ""));
const activeDoc = () => host.querySelector('[role="tablist"][aria-label="Open documents"] [role="tab"][aria-selected="true"]')?.id.replace(/^doc-tab-/, "") ?? null;
const column = () => host.querySelector('aside[aria-label="Source control"]');
const button = (text: string, scope: ParentNode = host) => [...scope.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent === text) ?? null;
const click = async (el: Element | null) => { expect(el).not.toBeNull(); await act(async () => { if (el instanceof HTMLElement) el.click(); }); };
const typeInto = async (field: HTMLTextAreaElement | null, text: string) => {
  expect(field).not.toBeNull();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(field, text);
    field?.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const setMode = async (mode: "developer" | "orchestrator") => { await act(async () => { saveMode(mode); }); };

describe("lenses without Code", () => {
  it("has five lenses in one order in every mode, and Developer and Mixed land on the Workspace", () => {
    expect(LENS_SCREENS).toEqual(["workspace", "graph", "board", "feed", "bus"]);
    expect(MODE_CONFIG.developer.lenses).toEqual(MODE_CONFIG.orchestrator.lenses);
    expect(MODE_CONFIG.developer.landing).toBe("workspace");
    expect(MODE_CONFIG.mixed.landing).toBe("workspace");
    expect(screenOf("code")).toBe("workspace");
  });
});

describe("the Developer layout", () => {
  it("in Orchestrator moves the live session with the strip only while documents or reviews are open", async () => {
    mem.set(MODE_KEY, "orchestrator");
    await mount();
    const center = host.querySelector('[data-region="center"]');
    const right = () => center?.nextElementSibling;
    const seat = (name: string) => host.querySelector(`[aria-label="Seats"] [role="tab"][aria-label^="${name}"]`);
    const switchSeats = async (pane: Element | null | undefined) => {
      expect(host.querySelectorAll("[data-ws-seats]")).toHaveLength(1);
      expect(pane?.querySelector("[data-ws-seats]")).toBeTruthy();
      await click(seat("codex-8"));
      expect(pane?.querySelector('[data-agent-slot="codex-8:trantor"] [data-interactive="true"]')).toBeTruthy();
      await click(seat("orchestrator"));
      expect(pane?.querySelector('[data-agent-slot="__orchestrator__"] [data-chat-visible="true"]')).toBeTruthy();
    };
    expect(center?.textContent).not.toContain("Changes · Project checkout");
    expect(calls).not.toContain("file_diff");
    expect(right()).toBeNull();
    const chat = center?.querySelector<HTMLTextAreaElement>('[aria-label="Chat draft"]');
    await typeInto(chat ?? null, "keep this draft");
    await switchSeats(center);
    await click(column()?.querySelector('button[title="Show the diff for bin/a.mjs"]') ?? null);
    expect(center?.querySelector('[data-review-target="diff:"]')?.textContent).toContain("new");
    expect(right()?.getAttribute("aria-label")).toBe("Session column");
    expect(right()?.querySelector('[aria-label="Chat draft"]')).toBe(chat);
    await switchSeats(right());
    expect(center?.querySelector('[data-review-target="diff:"]')).toBeTruthy();
    await act(async () => { setOpenIntent("trantor", { kind: "file", path: "README.md" }); });
    await click(center?.querySelector('[aria-label="Close a.mjs"]') ?? null);
    expect(activeDoc()).toBe("file::README.md");
    expect(right()?.querySelector("[data-ws-seats]")).toBeTruthy();
    await click(center?.querySelector('[aria-label="Close README.md"]') ?? null);
    expect(center?.querySelector('[aria-label="Chat draft"]')).toBe(chat);
    expect(chat?.value).toBe("keep this draft");
    expect(right()).toBeNull();
    await switchSeats(center);
  });

  it("keeps the terminal behind the orchestrator's Chat large enough to show a whole question (#19157)", async () => {
    mem.set(MODE_KEY, "orchestrator");
    await mount();
    const seat = (name: string) => host.querySelector(`[aria-label="Seats"] [role="tab"][aria-label^="${name}"]`);
    const behind = () => host.querySelector('[data-testid="terminal"][data-agent="orchestrator"]')?.parentElement;
    expect(behind()?.classList.contains("invisible")).toBe(true);
    expect(behind()?.className).toContain("min-w-[660px]");
    expect(behind()?.className).toContain("min-h-[420px]");
    // What is wider than the column is cut off there, and in front the terminal has the column's own size.
    // Never overflow-hidden: that box can still be scrolled, and a jump to an earlier message pushed the chat out of place.
    expect(behind()?.parentElement?.classList.contains("overflow-clip")).toBe(true);
    expect(behind()?.parentElement?.classList.contains("overflow-hidden")).toBe(false);
    await click(button("Terminal", host.querySelector('[role="group"][aria-label="Session view"], [aria-label="Session view"]') ?? host));
    expect(behind()?.className).toBe("absolute inset-0 flex flex-col ");
    await click(seat("codex-8"));
    expect(host.querySelector('[data-testid="terminal"][data-agent="codex-8"]')?.parentElement?.className ?? "").not.toContain("min-w-");
  });

  it("remembers independent preview and session widths across the first and last review", async () => {
    mem.set(MODE_KEY, "orchestrator");
    vi.stubGlobal("innerWidth", 1440);
    await mount();
    const resize = async (pane: string) => {
      const grip = host.querySelector(`[aria-label="Resize ${pane}"]`);
      expect(grip).toBeTruthy();
      await act(async () => { grip?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })); });
    };
    const width = () => host.querySelector<HTMLElement>('[data-region="center"] + aside')?.style.width;
    const open = () => click(column()?.querySelector('button[title="Show the diff for bin/a.mjs"]') ?? null);
    await act(async () => { togglePanel("right"); });
    await resize("preview");
    expect(width()).toBe("356px");
    await open();
    expect(width()).toBe("340px");
    await resize("session");
    await resize("session");
    expect(width()).toBe("372px");
    await click(host.querySelector('[data-region="center"] [aria-label="Close a.mjs"]'));
    expect(width()).toBe("356px");
    expect(host.querySelector('[data-region="center"] [data-ws-seats]')).toBeTruthy();
    await open();
    expect(width()).toBe("372px");
  });

  it.each(["orchestrator", "developer", "mixed"] as const)("in %s opens a review next to Changes and keeps one session on the right", async mode => {
    mem.set(MODE_KEY, mode);
    await mount();
    const center = column()?.nextElementSibling;
    const terminal = host.querySelector('[data-testid="terminal"]');
    expect(terminal).toBeTruthy();
    await click(column()?.querySelector('button[title="Show the diff for bin/a.mjs"]') ?? null);
    const session = center?.nextElementSibling;
    expect(center?.getAttribute("data-region")).toBe("center");
    expect(session?.getAttribute("aria-label")).toBe("Session column");
    const face = session?.querySelector('[aria-label="Session view"] button[aria-pressed="true"]');
    expect(face?.textContent).toBe(mode === "developer" ? "Terminal" : "Chat");
    expect(center?.querySelector('[data-review-target="diff:"]')?.textContent).toContain("new");
    const preview = center?.querySelector('[data-review-tab][data-preview] [role="tab"]');
    expect(preview?.getAttribute("aria-selected")).toBe("true");
    await act(async () => { preview?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); });
    expect(center?.querySelector("[data-review-tab][data-preview]")).toBeNull();
    await act(async () => { setOpenIntent("trantor", { kind: "file", path: "README.md" }); });
    expect(activeDoc()).toBe("file::README.md");
    expect(preview?.getAttribute("aria-selected")).toBe("false");
    await click(preview ?? null);
    expect(activeDoc()).toBeNull();
    expect(center?.querySelector("[data-review-target]")).toBeTruthy();
    await click(center?.querySelector('[aria-label="Close a.mjs"]') ?? null);
    expect(center?.querySelector("[data-review-target]")).toBeNull();
    expect(activeDoc()).toBe("file::README.md");
    expect(session?.querySelector('[data-testid="terminal"]')).toBe(terminal);
    expect(host.querySelectorAll('[data-agent-slot="__orchestrator__"]')).toHaveLength(1);
  });

  it.each(["orchestrator", "mixed", "developer"] as const)("in %s the right strip switches sessions without dismissing the center diff", async mode => {
    mem.set(MODE_KEY, mode);
    await mount();
    await click(column()?.querySelector('button[title="Show the diff for bin/a.mjs"]') ?? null);
    const center = host.querySelector('[data-region="center"]');
    const session = host.querySelector('[aria-label="Session column"]');
    const diff = center?.querySelector("[data-review-target]");
    expect(diff?.textContent).toContain("new");
    expect(host.querySelectorAll('[aria-label="Seats"]')).toHaveLength(1);
    expect(session?.querySelector('[data-slot="seat"]')?.firstElementChild?.hasAttribute("data-ws-seats")).toBe(true);
    expect(center?.querySelector('[data-ws-seats], [data-seat-view-bar], [aria-label$="agent tab"], [data-agent-slot]')).toBeNull();
    const seat = (name: string) => session?.querySelector(`[aria-label="Seats"] [aria-label^="${name}"][role="tab"]`) ?? null;
    const face = () => session?.querySelector('[aria-label="Session view"] button[aria-pressed="true"]')?.textContent;
    const original = session?.querySelector('[data-agent-slot="__orchestrator__"] [data-testid="terminal"]');
    expect(original).toBeTruthy();
    await click(seat("codex-8"));
    expect(session?.querySelector('[data-agent-slot="codex-8:trantor"] [data-interactive="true"]')).toBeTruthy();
    expect(host.querySelector('[data-agent-parking] [data-chat-visible="false"]')).toBeTruthy();
    expect(seat("codex-8")?.getAttribute("aria-selected")).toBe("true");
    expect(center?.querySelector("[data-review-target]")).toBe(diff);
    await click(button("Chat", session?.querySelector('[aria-label="Session view"]') ?? host));
    expect(face()).toBe("Chat");
    await click(seat("orchestrator"));
    expect(seat("orchestrator")?.getAttribute("aria-selected")).toBe("true");
    expect(session?.querySelector('[data-testid="terminal"]')).toBe(original);
    expect(face()).toBe(mode === "developer" ? "Terminal" : "Chat");
    expect(session?.querySelector('[data-chat-visible]')?.getAttribute("data-chat-visible")).toBe(String(mode !== "developer"));
    expect(center?.querySelector("[data-review-target]")).toBe(diff);
    expect(center?.querySelector('[data-review-tab] [aria-selected="true"]')).toBeTruthy();
  });

  it("keeps the orchestrator and runner tabs reachable together in a 320px session column", async () => {
    // happy-dom has no layout. Two 120px tabs fit with the actions on a separate row.
    const width = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
      if (this.parentElement?.hasAttribute("data-ws-seats")) return 318;
      return this.getAttribute("aria-label") === "Seats" ? 302 : 0;
    });
    const child = vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.querySelector(':scope > [role="tab"]') ? 120 : 64;
    });
    try {
      mem.set(MODE_KEY, "orchestrator");
      await mount();
      await click(column()?.querySelector('button[title="Show the diff for bin/a.mjs"]') ?? null);
      const strip = host.querySelector('[aria-label="Session column"] [aria-label="Seats"]');
      expect(strip?.querySelectorAll('[role="tab"]')).toHaveLength(2);
      await click(strip?.querySelector('[aria-label^="codex-8"]') ?? null);
      await click(strip?.querySelector('[aria-label^="orchestrator"]') ?? null);
      expect(host.querySelector('[data-slot="seat"] [data-agent-slot="__orchestrator__"]')).toBeTruthy();
    } finally {
      width.mockRestore();
      child.mockRestore();
    }
  });

  it("renders the left column, documents and bottom tools in the center, and the compact seat strip with chat", async () => {
    await mount();
    const ws = host.querySelector('[data-layout="developer"]');
    expect(ws).not.toBeNull();
    expect(column()).not.toBeNull();
    const centre = ws?.querySelector('[data-region="center"]');
    expect(ws?.querySelector('[aria-label="Session column"] [role="tablist"][aria-label="Seats"]')).toBeTruthy();
    expect(centre?.querySelector('[role="tablist"][aria-label="Open documents"]')).not.toBeNull();
    expect(centre?.querySelector('[role="group"][aria-label="Layout"]')).toBeNull();
    expect(centre?.querySelector('section[aria-label="Bottom panel"]')).not.toBeNull();
    expect([...(centre?.querySelectorAll('[role="tablist"][aria-label="Bottom panel tabs"] [role="tab"]') ?? [])].map(t => t.textContent))
      .toEqual(["Terminal", "Output", "Problems"]);
    expect(host.querySelector('[aria-label="Session column"] section[aria-label="Project panel"]')).not.toBeNull();
    expect(centre?.textContent).toContain("bin/a.mjs");
    expect(centre?.textContent).toContain("new");
    expect(host.querySelector('[data-region="center"] [data-slot="seat"]')).toBeNull();
  });

  it("opens documents in the centre from the changes, the tree and a search match", async () => {
    mem.set(REVIEWS_RIGHT_KEY, "false");
    await mount();
    await click(column()?.querySelector('button[title="Show the diff for bin/a.mjs"]') ?? null);
    expect(docTabs()).toEqual(["diff::bin/a.mjs"]);
    expect(host.querySelector('[data-testid="document-body"]')?.textContent).toContain("new");
    await click(button("Files", column() ?? host));
    await click(column()?.querySelector('[role="treeitem"][data-path="README.md"]') ?? null);
    expect(docTabs()).toEqual(["diff::bin/a.mjs", "file::README.md"]);
    expect(activeDoc()).toBe("file::README.md");
    await click(button("Search", column() ?? host));
    expect(column()?.querySelector("#v2-text-search")).not.toBeNull();
  });

  it("Agent shows one interactive terminal, follows the strip and leaves the center for documents", async () => {
    await mount();
    expect(host.querySelector("#bottom-panel-tab-agent")).toBeNull();
    const activity = () => host.querySelector('[data-testid="seat-agent"]');

    expect(activity()?.getAttribute("data-seat")).toBe("__orchestrator__");
    const codex = [...host.querySelectorAll('[role="tablist"][aria-label="Seats"] [role="tab"]')].find(t => (t.getAttribute("aria-label") ?? "").startsWith("codex-8"));
    await click(codex ?? null);
    expect(activity()?.getAttribute("data-seat")).toBe("codex-8:trantor");
    expect(host.querySelector('[data-region="center"] [data-slot="seat"]')).toBeNull();
    expect(activity()?.querySelector('[data-testid="terminal"]')?.getAttribute("data-agent")).toBe("codex-8");
    expect(activity()?.querySelector('[data-testid="terminal"]')?.getAttribute("data-interactive")).toBe("true");
    expect(host.querySelector('[data-center-tabs] [aria-label$="agent tab"]')).toBeNull();
    expect(host.querySelector("[data-seat-view-bar]")).toBeNull();
    expect(host.querySelector('[data-slot="documents"]')?.textContent).toContain("Open a file from Files");
    expect(host.querySelectorAll("input#v2-seatmsg")).toHaveLength(1);
  });

  it.each(["developer", "orchestrator"] as const)("from %s attaches each target once across tabs, modes and seats", async initialMode => {
    mem.set(MODE_KEY, initialMode);
    const doubles = new Map(["orchestrator", "codex-8"].map(agent => {
      const d = makeTerminalDouble({ surface: `pane-${agent}` });
      d.deps.termAttach = DEFAULT_TERMINAL_DEPS.termAttach;
      d.deps.termWrite = DEFAULT_TERMINAL_DEPS.termWrite;
      d.deps.termDetach = DEFAULT_TERMINAL_DEPS.termDetach;
      return [agent, d] as const;
    }));
    const panes: WorkspacePanes = { ...PANES, TerminalPane: props => <TerminalPane {...props} deps={doubles.get(props.agent)?.deps} /> };
    await mount(undefined, panes);
    expect(host.querySelector('[data-slot="seat"] [data-interactive]')?.getAttribute("data-interactive")).toBe(String(initialMode === "developer"));
    await click(button("Terminal", host.querySelector('[aria-label="Session view"]') ?? host));
    const terminal = host.querySelector('[data-interactive="true"]');
    expect(terminal).not.toBeNull();
    expect(attached).toEqual(["pane-orchestrator"]);
    await setMode("developer");
    expect(host.querySelector('[aria-label="Session column"] [data-interactive="true"]')).toBe(terminal);
    for (const tab of ["terminal", "output", "problems", "output"]) {
      await click(host.querySelector(`#bottom-panel-tab-${tab}`));
      expect(host.querySelector('[aria-label="Session column"] [data-interactive="true"]')).toBe(terminal);
      expect(terminal?.closest("[hidden], [inert]")).toBeNull();
    }
    await setMode("orchestrator");
    expect(host.querySelector('[data-slot="seat"] [data-interactive="true"]')).toBe(terminal);
    expect(host.querySelector('[data-region="center"] [aria-label="Seats"] [aria-selected="true"]')?.getAttribute("aria-label")).toContain("orchestrator");
    await click(host.querySelector('[title="Grid: every seat"]'));
    expect(host.querySelectorAll('[data-slot="seat"] [data-interactive="false"]')).toHaveLength(2);
    await act(async () => { doubles.get("orchestrator")?.emitData("q"); });
    expect(written).toEqual([]);
    await setMode("developer");
    await click(host.querySelector('[aria-label="Close bottom panel"]'));
    await act(async () => { togglePanel("right"); });
    expect(terminal?.closest("[data-agent-parking]")).toBeTruthy();
    await act(async () => { sendBottomPanel("show-agent"); });
    expect(host.querySelector('[aria-label="Session column"] [data-interactive="true"]')).toBe(terminal);
    await act(async () => { setOpenIntent("trantor", { kind: "file", path: "README.md" }); });
    const editor = host.querySelector('textarea[aria-label="Editor README.md"]');
    expect(editor).not.toBeNull();
    const seat = (name: string) => [...host.querySelectorAll('[aria-label="Seats"] [role="tab"]')].find(t => t.getAttribute("aria-label")?.startsWith(name)) ?? null;
    await click(seat("codex-8"));
    await click(seat("orchestrator"));
    expect(host.querySelector('textarea[aria-label="Editor README.md"]')).toBe(editor);
    expect(host.querySelector('[data-slot="documents"]')?.hasAttribute("inert")).toBe(false);
    expect(host.querySelector('[aria-label="Session column"] [data-interactive="true"]')).toBe(terminal);
    await act(async () => { doubles.get("orchestrator")?.emitData("x"); });
    expect(written).toEqual([{ sub: 1, data: "x" }]);
    expect(attached).toEqual(["pane-orchestrator", "pane-codex-8"]);
    expect(calls.filter(c => c === "term_attach")).toHaveLength(2);
    expect(detached).toEqual([]);
  });

  it("registers Focus search in files, which shows the Search view", async () => {
    await mount();
    await click(button("Changes", column() ?? host));
    await act(async () => { getCommands().find(c => c.id === "search.inFiles")?.run(); });
    expect(column()?.querySelector('[role="group"][aria-label="Source control view"] button[aria-pressed="true"]')?.textContent).toBe("Search");
  });

  it("names a markdown document once — the context row, never the preview's own toolbar (#14631)", async () => {
    setOpenIntent("trantor", { kind: "file", path: "README.md" });
    // SAFETY: Monaco cannot mount under happy-dom, so the editor seam swaps in the real FilePreview
    // (the light component this card changes); only the markdown path is exercised.
    const panes = { ...DEFAULT_PANES, TerminalPane: () => <div data-testid="terminal" />, RightPanel: DraftChat,
      FileEditor: (p: FileEditorProps) => <FilePreview kind="markdown" project={p.project} scope={p.scope} path={p.path} source={<div data-source />} /> };
    await act(async () => {
      root.render(<WorkspacePanesContext.Provider value={panes}><WorkspaceScreen client={client()} project="trantor" onNavigate={() => undefined} /></WorkspacePanesContext.Provider>);
    });
    expect(host.querySelector('[data-preview="markdown"]')).not.toBeNull();
    // One title row: the context row names it once; the body below (preview toolbar included) never repeats it.
    const context = host.querySelector("[data-context-row]")?.textContent ?? "";
    expect(context.match(/README\.md/g)).toHaveLength(1);
    expect(host.querySelector("[data-testid='document-body']")?.textContent ?? "").not.toContain("README.md");
    expect([...host.querySelectorAll("button")].some(b => b.textContent === "Preview")).toBe(true);
  });
});

describe("switching modes keeps work", () => {
  it("keeps an open dirty document and the chat draft mounted across Developer and Orchestrator", async () => {
    setOpenIntent("trantor", { kind: "file", path: "src/a.ts" });
    await mount();
    const dot = () => host.querySelector('[role="tab"][id="doc-tab-file::src/a.ts"] [title="Unsaved changes"]');
    const editor = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Editor src/a.ts"]');
    await typeInto(editor, "unsaved words");
    const doc = host.querySelector('[data-slot="documents"]');
    expect(docTabs()).toEqual(["file::src/a.ts"]);
    expect(dot()).not.toBeNull();
    const chat = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Chat draft"]');
    await typeInto(chat, "half a thought");
    await setMode("orchestrator");
    expect(host.querySelector('[data-layout="orchestrator"]')).not.toBeNull();
    expect(host.querySelector('[data-slot="documents"]')).toBe(doc);
    expect(host.querySelector('textarea[aria-label="Editor src/a.ts"]')).toBe(editor);
    expect(host.querySelector('textarea[aria-label="Chat draft"]')).toBe(chat);
    expect(chat?.value).toBe("half a thought");
    await setMode("developer");
    expect(host.querySelector('[data-slot="documents"]')).toBe(doc);
    expect(docTabs()).toEqual(["file::src/a.ts"]);
    expect(dot()).not.toBeNull();
    expect(host.querySelector('textarea[aria-label="Editor src/a.ts"]')).toBe(editor);
    expect(editor?.value).toBe("unsaved words");
    expect(host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Chat draft"]')?.value).toBe("half a thought");
  });

  it("in Orchestrator keeps a dirty document open through Terminal and back", async () => {
    mem.set(MODE_KEY, "orchestrator");
    setOpenIntent("trantor", { kind: "file", path: "README.md" });
    await mount();
    const docs = () => host.querySelector('[data-slot="documents"]');
    const row = host.querySelector('[data-center-tabs]');
    const doc = row?.querySelector('[id="doc-tab-file::README.md"]');
    const editor = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Editor README.md"]');
    await typeInto(editor, "keep this draft");
    expect(row?.querySelector('[aria-label$="agent tab"]')).toBeNull();
    const session = host.querySelector('[aria-label="Session column"]');
    for (const face of ["Terminal", "Chat"]) {
      await click(button(face, session?.querySelector('[aria-label="Session view"]') ?? host));
      expect(session?.querySelector('[aria-label="Session view"] [aria-pressed="true"]')?.textContent).toBe(face);
      expect(docs()?.hasAttribute("inert")).toBe(false);
      expect(doc?.getAttribute("aria-selected")).toBe("true");
    }
    expect(host.querySelector('textarea[aria-label="Editor README.md"]')).toBe(editor);
    expect(editor?.value).toBe("keep this draft");
    expect(doc?.querySelector('[title="Unsaved changes"]')).not.toBeNull();
  });

  it("lists every open file, activates a hidden file and closes from the menu", async () => {
    await mount();
    for (const path of ["one.ts", "two.ts", "three.ts", "four.ts"]) {
      await act(async () => { setOpenIntent("trantor", { kind: "file", path }); });
    }
    await click(button("4 open"));
    const menu = () => host.querySelector('[role="menu"][aria-label="Open files"]');
    expect([...menu()!.querySelectorAll('[role="menuitem"]')].map(t => t.textContent)).toEqual(["one.ts", "two.ts", "three.ts", "four.ts"]);
    await click(button("one.ts", menu()!));
    expect(activeDoc()).toBe("file::one.ts");
    expect(menu()).toBeNull();
    await click(button("4 open"));
    await click(menu()!.querySelector('[aria-label="Close two.ts"]'));
    expect(docTabs()).toEqual(["file::one.ts", "file::three.ts", "file::four.ts"]);
  });

  it("at 460px keeps the avatar and shows icon-only seat views with accessible names", async () => {
    mem.set(MODE_KEY, "orchestrator");
    const scrolled = vi.fn();
    vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(scrolled);
    vi.stubGlobal("ResizeObserver", class {
      constructor(private callback: (entries: ResizeObserverEntry[]) => void) {}
      observe(target: Element) {
        if (target.getAttribute("aria-label") === "Open documents") {
          Object.defineProperty(target, "scrollWidth", { configurable: true, value: 700 });
          Object.defineProperty(target, "clientWidth", { configurable: true, value: 180 });
        }
        // SAFETY: the fixture supplies the only ResizeObserverEntry fields read by these components.
        this.callback([{ target, contentRect: { width: 460 } } as ResizeObserverEntry]);
      }
      unobserve() {}
      disconnect() {}
    });
    await mount();
    const strip = host.querySelector('[data-region="center"] [aria-label="Seats"]');
    expect(strip?.querySelector('[aria-selected="true"] [data-variant="full"]')).toBeTruthy();
    const views = [...host.querySelectorAll('[aria-label="Seat views"] button')];
    expect(views.map(t => t.getAttribute("aria-label"))).toEqual(["Session"]);
    expect(views.every(t => !t.textContent)).toBe(true);
    expect(host.querySelector('[aria-label="Scroll tabs right"]')).not.toBeNull();
    await act(async () => { setOpenIntent("trantor", { kind: "file", path: "four.ts" }); });
    expect(scrolled).toHaveBeenCalledWith({ block: "nearest", inline: "nearest" });
    vi.restoreAllMocks();
  });

  it.each(["orchestrator", "mixed", "developer"] as const)("in %s an avatar selects its Terminal and retains documents", async mode => {
    mem.set(MODE_KEY, mode);
    setOpenIntent("trantor", { kind: "file", path: "README.md" });
    await mount();
    const avatars = [...host.querySelectorAll('[aria-label="Seats"] [role="tab"]')];
    const selected = avatars.find(t => t.getAttribute("aria-selected") === "true");
    expect(selected?.getAttribute("aria-label")).toContain("orchestrator");
    await click(selected ?? null);
    expect(host.querySelector('[data-slot="documents"]')?.classList.contains("hidden")).toBe(false);
    await click(host.querySelector('[id="doc-tab-file::README.md"]'));
    const codex = avatars.find(t => t.getAttribute("aria-label")?.startsWith("codex-8"));
    await click(codex ?? null);
    expect(codex?.getAttribute("aria-selected")).toBe("true");
    const slot = '[aria-label="Session column"] [data-slot="seat"]';
    expect(host.querySelector(`${slot} [data-testid="terminal"]`)?.getAttribute("data-agent")).toBe("codex-8");
    expect(host.querySelector('[data-region="center"] [data-seat-view-bar]')).toBeNull();
    expect(activeDoc()).toBe("file::README.md");
    expect(docTabs()).toEqual(["file::README.md"]);
    await click(host.querySelector('[id="doc-tab-file::README.md"]'));
    expect(host.querySelector('[data-slot="documents"]')?.classList.contains("hidden")).toBe(false);
    expect(codex?.getAttribute("aria-selected")).toBe("true");
  });
});

describe("intents that opened Code land in the Workspace", () => {
  it("a file intent opens its editor tab at the line, in the seat's scope, and is consumed", async () => {
    setOpenIntent("trantor", { kind: "file", path: "src/a.ts", line: 4, col: 2, seat: "codex-8" });
    await mount();
    expect(docTabs()).toEqual(["file:codex-8:src/a.ts"]);
    expect(takeOpenIntent("trantor")).toBeUndefined();
  });

  it("change, conflict and commit intents open the diff, the merge view and the history document", async () => {
    await mount();
    await act(async () => { setOpenIntent("trantor", { kind: "change", path: "bin/a.mjs" }); });
    await act(async () => { setOpenIntent("trantor", { kind: "conflict", path: "src/c.ts" }); });
    await act(async () => { setOpenIntent("trantor", { kind: "commit", sha: "fedcba9" }); });
    expect(docTabs()).toEqual(["diff::bin/a.mjs", "conflict:", "history:"]);
    expect(host.querySelector('[data-testid="history-document"]')?.textContent).toContain("Land the checkout panel");
  });

  it("a change intent for a file with no uncommitted change opens the file itself", async () => {
    setOpenIntent("trantor", { kind: "change", path: "src/clean.ts" });
    await mount();
    expect(docTabs()).toEqual(["file::src/clean.ts"]);
  });

  it("a folder intent opens Files with that folder and the ones above it left open", async () => {
    setOpenIntent("trantor", { kind: "folder", path: "src/lib" });
    await mount();
    expect(column()?.querySelector('[role="group"][aria-label="Source control view"] button[aria-pressed="true"]')?.textContent).toBe("Files");
    expect(JSON.parse(mem.get(expandedKey("trantor", null)) ?? "[]")).toEqual(["src", "src/lib"]);
  });

  it("a remote source-control intent opens the read-only remote review document", async () => {
    await mount();
    await act(async () => { setOpenIntent("trantor", { kind: "source-control", seat: "kimi-9", machine: "other-host" }); });
    expect(docTabs()).toEqual(["remote:other-host:kimi-9"]);
    expect(host.querySelector('[data-testid="remote-code"]')).not.toBeNull();
  });

  it("a graph file offers the way back, and Cmd+[ returns to the graph", async () => {
    setOpenIntent("trantor", { kind: "file", path: "src/a.ts", fromGraph: true });
    const gone: string[] = [];
    await mount(s => gone.push(s));
    expect(currentGraphBack()).toEqual({ project: "trantor", path: "src/a.ts" });
    expect(host.querySelector('[data-testid="back-to-graph"]')).not.toBeNull();
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "[", metaKey: true, cancelable: true })); });
    expect(gone).toEqual(["graph"]);
    expect(currentGraphBack()).toBeNull();
  });
});

describe("from the map (#19047)", () => {
  const chip = () => host.querySelector<HTMLElement>('[data-testid="back-to-graph"]');
  it("a commit offers the way back, and only that commit", async () => {
    setOpenIntent("trantor", { kind: "commit", sha: "abc1234", fromGraph: true });
    const gone: string[] = [];
    await mount(s => gone.push(s));
    expect(chip()).not.toBeNull();
    await act(async () => { setOpenIntent("trantor", { kind: "commit", sha: "def5678" }); });
    expect(chip()).toBeNull();
    await act(async () => { setOpenIntent("trantor", { kind: "commit", sha: "abc1234", fromGraph: true }); });
    await click(chip()); expect(gone).toEqual(["graph"]);
  });
  it("a question stands there until it is sent, can be taken back, and offers the way back", async () => {
    runSavedPrompt("trantor", { id: "map-question", name: "Question on the map", text: "On the project map: What is slow?" });
    setGraphBack({ project: "trantor", question: true });
    const gone: string[] = [];
    await mount(s => gone.push(s));
    const bar = () => host.querySelector("[data-map-question]");
    expect(bar()?.textContent).toContain("Not sent yet."); expect(bar()?.textContent).toContain("What is slow?");
    await click(button("Don't send")); expect(bar()?.textContent).not.toContain("What is slow?"); expect(takeSavedPrompt("trantor")).toBeNull();
    await click(chip()); expect(gone).toEqual(["graph"]); expect(bar()).toBeNull();
  });
  it("the waiting question has lines of its own, without the part's files before it, and all of it on hover (#19072)", async () => {
    const first = 'About the part "Shop (web)" on the project map (web/(shop)/page.tsx, web/cart.ts and more): Why is it: slow?', text = `${first}\n\nOn the project map: And who calls it?`;
    runSavedPrompt("trantor", { id: "map-question", name: "Question on the map", text });
    await mount();
    const question = host.querySelector("[data-map-question] [data-question]");
    expect(question?.textContent).toBe("Why is it: slow?\n\nAnd who calls it?"); expect(question?.className).toContain("line-clamp-2");
    expect(question?.closest("[title]")?.getAttribute("title")).toBe(text);
    // The buttons wrap below it instead of taking its width.
    expect(question?.parentElement?.className).toContain("basis-full"); expect(host.querySelector("[data-map-question]")?.className).toContain("flex-wrap");
  });
  it("expands a long waiting question on press so it can be read to its end, and folds it back (#19103)", async () => {
    const long = "On the project map: What does this site do, which pages does a passenger use to find the next ferry, where are the ticket prices shown, and how are service notices published?";
    runSavedPrompt("trantor", { id: "map-question", name: "Question on the map", text: long });
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) { return this.hasAttribute("data-question") ? 96 : 0; });
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) { return this.hasAttribute("data-question") ? 36 : 0; });
    try {
      await mount();
      const question = () => host.querySelector("[data-map-question] [data-question]");
      expect(question()?.className).toContain("line-clamp-2");
      // "block" beside the clamp wins in the built CSS, and the whole question stands there (#19157).
      expect(question()?.classList.contains("block")).toBe(false);
      expect(button("Show more", host.querySelector("[data-map-question]") ?? host)).not.toBeNull();
      const bar = () => host.querySelector<HTMLElement>("[data-map-question]");
      expect(bar()?.classList.contains("absolute")).toBe(false);
      vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(88);
      await click(question());
      // Open it lies over the rows below and keeps its folded place, so the chat box doesn't move.
      expect(bar()?.classList.contains("absolute")).toBe(true);
      expect(bar()?.parentElement?.style.height).toBe("88px");
      expect(question()?.className).not.toContain("line-clamp-2");
      expect(question()?.closest("button")?.getAttribute("aria-expanded")).toBe("true");
      const less = button("Show less", host.querySelector("[data-map-question]") ?? host);
      expect(less).not.toBeNull();
      await click(less);
      expect(question()?.className).toContain("line-clamp-2");
      expect(question()?.closest("button")?.getAttribute("aria-expanded")).toBe("false");
      expect(bar()?.classList.contains("absolute")).toBe(false);
      expect(bar()?.parentElement?.style.height).toBe("");
    } finally { vi.restoreAllMocks(); }
  });
  it("with a file open in Orchestrator keeps the side session navigation compact and flex-sized so the chat box stays visible (#19103)", async () => {
    mem.set(MODE_KEY, "orchestrator");
    vi.stubGlobal("innerWidth", 1024);
    vi.stubGlobal("innerHeight", 680);
    setOpenIntent("trantor", { kind: "file", path: "README.md" });
    const wake = { wakes: new Map(), start: vi.fn(), bringIn: vi.fn() };
    await act(async () => {
      root.render(<WorkspacePanesContext.Provider value={PANES}>
        <WorkspaceScreen client={client()} project="trantor" onNavigate={() => undefined} orchestratorLive={false} wake={wake} />
      </WorkspacePanesContext.Provider>);
    });
    const session = host.querySelector('[aria-label="Session column"]');
    expect(session).not.toBeNull();
    // Compact seat strip: no 88px full astronaut or Focus/Split/Grid row eating height above the composer.
    expect(session?.querySelector('[data-variant="full"]')).toBeNull();
    expect(session?.querySelector('[role="group"][aria-label="Layout"]')).toBeNull();
    // SeatActivity takes remaining flex space rather than asking for height: 100% below the navigation chrome.
    const activity = session?.querySelector('[data-testid="seat-agent"]');
    expect(activity?.className).toContain("flex-1");
    expect(activity?.className).not.toContain("h-full");
    expect(session?.querySelector(".m-5")).toBeNull();
    // Closing the file restores the full strip in the centre.
    await click(host.querySelector('[data-region="center"] [aria-label="Close README.md"]'));
    expect(host.querySelector('[data-region="center"] [data-variant="full"]')).not.toBeNull();
  });
});

describe("Mixed mode (#14621)", () => {
  // The centre the Mixed layout really renders, not MixedReview on its own: the drill found it never mounted.
  const review = (seat: string) => ({
    project: "trantor", seat, tip: "a".repeat(40), base: "b".repeat(40), approvedTip: null, pendingCount: 1, reapprove: false,
    hunks: [{ id: "1".repeat(64), path: "bin/a.mjs", body: " ctx\n-old\n+new\n", decision: null }],
  });
  const mixedClient = () => new HubClient("http://hub.test", async ({ method, path }) => {
    if (path.startsWith("/peers")) return { status: 200, body: JSON.stringify({ peers: PEERS }) };
    if (method === "GET" && path.startsWith("/review?")) {
      const seat = new URLSearchParams(path.slice(8)).get("seat") ?? "";
      return { status: 200, body: JSON.stringify(review(seat)) };
    }
    return { status: 200, body: JSON.stringify({ tasks: [], holds: [], entries: [], messages: [] }) };
  });
  const mountMixed = async () => {
    mem.set(MODE_KEY, "mixed");
    mem.set("trantor.v2.workspace.seat.trantor", "codex-8:trantor");
    await act(async () => {
      root.render(<WorkspacePanesContext.Provider value={PANES}><WorkspaceScreen client={mixedClient()} project="trantor" onNavigate={() => undefined} /></WorkspacePanesContext.Provider>);
    });
  };

  it("shows the seat's per-hunk review with Approve in the Developer layout's centre", async () => {
    await mountMixed();
    expect(host.querySelector('[data-layout="developer"]')).not.toBeNull();
    const centre = host.querySelector('[data-slot="review"]');
    expect(centre).not.toBeNull();
    expect(button("Approve", centre ?? host)).not.toBeNull();
    expect(host.querySelector('[data-slot="documents"]')?.className).toContain("hidden");
  });

  it("a file opened from Files fronts the document, and the pinned Review tab brings the review back", async () => {
    await mountMixed();
    await click(button("Files", column() ?? host));
    await click(column()?.querySelector('[role="treeitem"][data-path="README.md"]') ?? null);
    expect(activeDoc()).toBe("file::README.md");
    expect(host.querySelector('[data-slot="review"]')).toBeNull();
    await click(button("Review"));
    expect(button("Approve", host.querySelector('[data-slot="review"]') ?? host)).not.toBeNull();
  });

  it("Developer mode keeps the documents centre with no review", async () => {
    await mount();
    expect(host.querySelector('[data-slot="review"]')).toBeNull();
    expect(button("Approve")).toBeNull();
  });
});
