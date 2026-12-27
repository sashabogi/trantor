// @vitest-environment happy-dom
// #13987 drill: one unreadable harness store leaves a quiet note; the sessions that were read still list.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { SessionsMode } from "./SessionsMode";
// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const LISTING = {
  sessions: [{ id: "c1", harness: "claude", title: "Fix the session list", lastMessage: "", messageCount: 4, model: "", branch: "", updatedAt: Date.now(), cwd: "/x" }],
  warnings: [{ store: "opencode", message: "OpenCode session store: file is not a database" }],
};

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  mockIPC(command => (command === "sessions_list" ? JSON.stringify(LISTING) : null));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); clearMocks(); vi.useRealTimers(); });

describe("SessionsMode", () => {
  it("lists the readable sessions and notes the unreadable store quietly", async () => {
    await act(async () => { root.render(<SessionsMode project="trantor" onOpenClaude={() => undefined} />); });
    await act(async () => { await new Promise(r => setTimeout(r, 20)); });
    expect(host.textContent).toContain("Fix the session list");
    expect(host.textContent).toContain("1 sessions");
    const note = host.querySelector('[data-store-warning="opencode"]');
    expect(note?.textContent).toBe("OpenCode sessions could not be read, so they are not listed.");
    expect(note?.getAttribute("title")).toContain("file is not a database");
    expect(host.querySelector(".text-tr-fail")).toBeNull();
  });
});

const chat = (id: string, title: string, harness = "claude") => ({ ...LISTING.sessions[0], id, title, harness });
const hit = (id: string, text = "needle in the conversation", turn = 2) => ({
  chat: id, title: "Saved chat", turn, role: "agent", at: "2026-12-01T12:00:00Z", text,
});
const found = (hits: ReturnType<typeof hit>[], indexing = false) => JSON.stringify({ hits,
  total: hits.length, chats: new Set(hits.map(h => h.chat)).size, indexing, done: 1, of: 3 });
const tick = async (ms = 250) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
async function type(query: string) {
  await act(async () => {
    const input = host.querySelector("input")!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, query);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function click(text: string) {
  const button = [...host.querySelectorAll("button")].find(b => b.textContent?.includes(text))!;
  await act(async () => button.click());
}
async function renderSearch(onOpenClaude = vi.fn(), project = "alpha") {
  await act(async () => root.render(<SessionsMode project={project} onOpenClaude={onOpenClaude} />));
  return onOpenClaude;
}

describe("SessionsMode conversation search", () => {
  beforeEach(() => vi.useFakeTimers());

  it("waits for two letters and debounces fast typing", async () => {
    const searches = vi.fn().mockReturnValue(found([]));
    mockIPC((command, args) => command === "history_search" ? searches(args) : JSON.stringify(LISTING));
    await renderSearch();
    await type("n"); await tick(1000);
    expect(searches).not.toHaveBeenCalled();
    await type("ne"); await tick(200);
    await type("need"); await tick(249);
    expect(searches).not.toHaveBeenCalled();
    await tick(1);
    expect(searches).toHaveBeenCalledExactlyOnceWith({ project: "alpha", query: "need", limit: 50 });
  });

  it("ignores a late answer after a new query, project, or clearing the field", async () => {
    const resolvers: Array<(value: string) => void> = [];
    mockIPC(command => command === "history_search" ? new Promise(resolve => resolvers.push(resolve)) : JSON.stringify(LISTING));
    await renderSearch();
    await type("old"); await tick();
    await type("new"); await tick();
    await act(async () => resolvers[1](found([hit("claude:missing", "new result")])));
    await act(async () => resolvers[0](found([hit("claude:missing", "old result")])));
    expect(host.textContent).toContain("new result");
    expect(host.textContent).not.toContain("old result");
    await type("pending"); await tick();
    await renderSearch(vi.fn(), "beta");
    await act(async () => resolvers[2](found([hit("claude:missing", "wrong project")])));
    expect(host.textContent).not.toContain("wrong project");
    await tick();
    await type("");
    await act(async () => resolvers[3](found([hit("claude:missing", "cleared result")])));
    expect(host.textContent).not.toContain("cleared result");
  });

  it("keeps session matches first, groups places once per chat, and opens Claude normally", async () => {
    const sessions = [chat("c1", "needle title"), chat("c2", "Other chat")];
    mockIPC(command => command === "history_search"
      ? found([hit("claude:c1"), ...[2, 3, 4, 5].map(turn => hit("claude:c2", "needle found here", turn)), hit("claude:c2")])
      : JSON.stringify({ sessions, warnings: [] }));
    const open = await renderSearch();
    await type("needle"); await tick();
    expect(host.textContent!.indexOf("needle title")).toBeLessThan(host.textContent!.indexOf("Said in the conversation"));
    expect(host.textContent).toContain("and 3 more places");
    expect([...host.querySelectorAll("button")].filter(b => b.textContent?.includes("Other chat"))).toHaveLength(1);
    expect([...host.querySelectorAll("button")].filter(b => b.textContent?.includes("needle title"))).toHaveLength(1);
    await click("Other chat");
    expect(open).toHaveBeenCalledExactlyOnceWith(sessions[1]);
  });

  it("keeps title matches when the command fails and when its rows are malformed", async () => {
    let malformed = false;
    mockIPC(command => {
      if (command === "history_search") {
        if (malformed) return found([{ ...hit("claude:x"), turn: 0 }]);
        throw new Error("private CLI error");
      }
      return JSON.stringify(LISTING);
    });
    await renderSearch(); await type("session"); await tick();
    expect(host.textContent).toContain("Fix the session list");
    expect(host.textContent).toContain("The conversations could not be searched.");
    expect(host.textContent).not.toContain("private CLI error");
    malformed = true;
    await type("list"); await tick();
    expect(host.textContent).toContain("The conversations could not be searched.");
    expect(host.textContent).toContain("Fix the session list");
  });

});

describe("SessionsMode indexing and scopes", () => {
  beforeEach(() => vi.useFakeTimers());

  it("shows indexing progress, retries three times, and stops", async () => {
    const searches = vi.fn(() => found([], true));
    mockIPC(command => command === "history_search" ? searches() : JSON.stringify(LISTING));
    await renderSearch(); await type("needle"); await tick();
    expect(host.textContent).toContain("History index is being built (1 of 3)");
    expect(host.textContent).not.toContain("No sessions match");
    await tick(1500 * 10);
    expect(searches).toHaveBeenCalledTimes(4);
  });

  it("shows results when indexing finishes and cancels retries on unmount", async () => {
    const searches = vi.fn().mockReturnValueOnce(found([], true)).mockReturnValue(found([hit("claude:missing")]));
    mockIPC(command => command === "history_search" ? searches() : JSON.stringify(LISTING));
    await renderSearch(); await type("needle"); await tick(); await tick(1500);
    expect(host.textContent).toContain("needle in the conversation");
    expect(host.textContent).not.toContain("History index is being built");
    searches.mockReturnValue(found([], true));
    await type("another"); await tick();
    await act(async () => root.render(null));
    await tick(10000);
    expect(searches).toHaveBeenCalledTimes(3);
  });

  it("keeps Worktree and All filtering session details without conversation searches", async () => {
    const searches = vi.fn(() => found([hit("claude:missing")]));
    mockIPC(command => command === "history_search" ? searches() : JSON.stringify(LISTING));
    await renderSearch(); await type("session");
    await click("Worktree"); await tick(2000);
    expect(host.textContent).toContain("Fix the session list");
    expect(host.textContent).toContain("Conversation search is available in Project scope");
    await click("All"); await tick(2000);
    expect(host.textContent).toContain("Fix the session list");
    expect(searches).not.toHaveBeenCalled();
    await click("Project"); await tick();
    expect(searches).toHaveBeenCalledTimes(1);
    await click("All");
    expect(host.textContent).not.toContain("Said in the conversation");
  });

});

describe("SessionsMode opening search results", () => {
  beforeEach(() => vi.useFakeTimers());

  it("explains why a hit absent from the loaded sessions cannot open", async () => {
    mockIPC(command => command === "history_search" ? found([hit("kimi:gone")]) : JSON.stringify(LISTING));
    await renderSearch(); await type("needle"); await tick();
    expect(host.textContent).toContain("This chat is not in the available session stores");
    expect(host.querySelector("button:disabled")?.textContent).toContain("Saved chat");
  });

  it.each(["codex", "opencode", "kimi"])("opens %s read-only and scrolls only to a verified turn", async harness => {
    const scroll = vi.fn();
    const original = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scroll;
    try {
      mockIPC(command => {
        if (command === "history_search") return found([hit(`${harness}:s1`)]);
        if (command === "session_transcript") return JSON.stringify([{ role: "user", text: "hello" }, { role: "assistant", text: "needle in the conversation" }]);
        return JSON.stringify({ sessions: [chat("s1", "Other chat", harness)], warnings: [] });
      });
      const open = await renderSearch(); await type("needle"); await tick(); await click("Other chat");
      expect(host.textContent).toContain("read-only");
      expect(scroll).toHaveBeenCalledExactlyOnceWith({ block: "center" });
      expect(open).not.toHaveBeenCalled();
    } finally { HTMLElement.prototype.scrollIntoView = original; }
  });

  it("opens at the top and explains when a history turn does not map", async () => {
    mockIPC(command => {
      if (command === "history_search") return found([hit("codex:s1", "needle", 5)]);
      if (command === "session_transcript") return JSON.stringify([{ role: "assistant", text: "needle" }]);
      return JSON.stringify({ sessions: [chat("s1", "Other chat", "codex")], warnings: [] });
    });
    await renderSearch(); await type("needle"); await tick(); await click("Other chat");
    expect(host.textContent).toContain("Opened at the top; the found message could not be matched");
  });
});
