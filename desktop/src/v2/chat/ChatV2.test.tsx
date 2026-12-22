// @vitest-environment happy-dom
// #14327: Chat hosted by the 2.0 shell draws the 2.0 transcript and one session header instead of the
// classic header, and nothing the classic header did is lost: the model, the status line, Hand off and its confirm.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InvokeArgs } from "@tauri-apps/api/core";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { SessionHeader } from "../screens/Workspace/SessionHeader";
import type { HandoffState } from "../../features/workspace/handoffState";
import { Chat, type ChatDeps } from "../../features/chat/Chat";
import { READER_JUMP_EVENT } from "../../features/chat/scrollPin";
import type { Block, ToolResult, Turn } from "../../features/chat/streaming";

// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Call = { cmd: string; args?: InvokeArgs };

const meta = (model: string, branch = "") => ({ model, version: "", branch, context: { tokens: null, window: 0, frac: null } });

type Answered = string | string[] | null | { current: number; generation: number; binding: object };
// SAFETY: Chat types each invoke by the command it sends and the fake answers that command's own shape.
const answer = <T,>(value: Answered): T => value as T;

/** An in-memory ChatDeps over a fixed transcript; the heavy children render nothing. */
function makeDeps(turns: Turn[], results: ToolResult[], opts: { model?: string; status?: string; pane?: boolean; branch?: string } = {}) {
  const calls: Call[] = [];
  const handlers = new Map<string, Array<(ev: { payload: unknown }) => void>>();
  const deps: ChatDeps = {
    invoke: <T,>(cmd: string, args?: InvokeArgs): Promise<T> => {
      calls.push({ cmd, args });
      if (cmd === "orchestrator_chat") return Promise.resolve(answer<T>(JSON.stringify([turns, results, turns.length, meta(opts.model ?? "", opts.branch), []])));
      if (cmd === "chat_watch") return Promise.resolve(answer<T>({ current: turns.length, generation: 1, binding: { project: "p", machine: "mac", seat: "orchestrator", sessionId: "s1", pane: "surf1", worktree: "/projects/p" } }));
      if (cmd === "orchestrator_status") return Promise.resolve(answer<T>(opts.status ?? "idle"));
      if (cmd === "wake_in_progress") return Promise.resolve(answer<T>([]));
      return Promise.resolve(answer<T>(null));
    },
    listen: <T,>(event: string, cb: (ev: { payload: T }) => void) => {
      // SAFETY: the container erases the payload type; each fire below sends exactly what Chat's own decode expects.
      handlers.set(event, [...(handlers.get(event) ?? []), cb as (ev: { payload: unknown }) => void]);
      return Promise.resolve(() => {});
    },
    orchestratorOf: async () => (opts.pane === false ? null : { project: "p", agent: "orch", surface: "surf1", kind: "orch" }),
    answerAtSession: async () => {},
    Composer: () => null,
    TerminalPane: () => null,
  };
  return { deps, calls, handlers };
}

let host: HTMLDivElement;
let root: Root;
let handoffs: HandoffState[];
beforeEach(() => {
  handoffs = [];
  mockIPC(cmd => cmd === "handoff_states" ? handoffs : null);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(async () => { await act(async () => { root.unmount(); }); host.remove(); clearMocks(); });

const flush = () => act(async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); });
const mount = async (deps: ChatDeps, extra: Partial<Parameters<typeof Chat>[0]> = {}) => {
  await act(async () => { root.render(<Chat project="p" dock="pane" variant="v2" onDock={() => {}} onClose={() => {}} deps={deps} {...extra} />); });
  await flush();
};
const button = (label: string) => [...host.querySelectorAll("button")].find(b => b.textContent?.trim() === label) ?? null;
const click = (el: Element | null) => act(async () => { if (el instanceof HTMLElement) el.click(); });
const say = (t: string): Block => ({ kind: "text", text: t });

const talk: Turn[] = [
  { role: "user", blocks: [say("check the build")], ts: 1000 },
  { role: "assistant", blocks: [{ kind: "tool", tool: "Bash", text: "ls", tool_id: "t1", tool_kind: "command" }, say("It builds.")], ts: 2000 },
];

describe("Chat in the 2.0 shell", () => {
  it("contains long paths and wide tables inside a vertically scrolling transcript (#14647)", async () => {
    const path = "/workspace/" + "unbroken-directory".repeat(40) + "/file.ts";
    const columns = Array.from({ length: 12 }, (_, i) => `Column ${i}`);
    const markdown = [
      `Inspect \`${path}\` and ${path}`,
      "",
      `| ${columns.join(" | ")} |`,
      `| ${columns.map(() => "---").join(" | ")} |`,
      `| ${columns.map(() => "readable label").join(" | ")} |`,
      "",
      "```text", path, "```",
    ].join("\n");
    const { deps } = makeDeps([{ role: "assistant", blocks: [say(markdown)] }], []);
    await mount(deps);
    const transcript = host.querySelector('[data-testid="transcript"]');
    const scroller = transcript?.parentElement;
    expect(scroller?.classList.contains("overflow-x-hidden")).toBe(true);
    expect(scroller?.classList.contains("overflow-y-auto")).toBe(true);
    const prose = host.querySelector("[data-markdown]");
    let ancestor = prose;
    while (ancestor && ancestor !== host) {
      expect(ancestor.classList.contains("min-w-0")).toBe(true);
      ancestor = ancestor.parentElement;
    }
    expect(prose?.className).toContain("[overflow-wrap:anywhere]");
    const code = prose?.querySelector("code");
    expect(code?.textContent).toBe(path);
    expect(code?.className).toContain("[overflow-wrap:anywhere]");
    expect(code?.classList.contains("whitespace-normal")).toBe(true);
    const table = prose?.querySelector("table");
    expect(table?.querySelectorAll("th")).toHaveLength(12);
    expect(table?.parentElement?.classList.contains("overflow-x-auto")).toBe(true);
    expect(table?.parentElement?.classList.contains("max-w-full")).toBe(true);
    expect(prose?.querySelector("pre")?.classList.contains("overflow-x-auto")).toBe(true);
    if (!scroller) throw new Error("Missing transcript scroll container");
    scroller.scrollTop = 45;
    scroller.scrollLeft = 120;
    await act(async () => { scroller.dispatchEvent(new Event("scroll")); });
    expect(scroller.scrollLeft).toBe(0);
    expect(scroller.scrollTop).toBe(45);
    // A nested table's own horizontal scrolling must survive bubbling scroll events.
    const tableBox = table?.parentElement;
    if (!tableBox) throw new Error("Missing table scroll container");
    tableBox.scrollLeft = 80;
    await act(async () => { tableBox.dispatchEvent(new Event("scroll", { bubbles: true })); });
    expect(tableBox.scrollLeft).toBe(80);
  });

  it("renders the 2.0 transcript, not the classic bubbles, and one header and no classic speaker labels", async () => {
    const { deps } = makeDeps(talk, [{ tool_id: "t1", ok: true, preview: "x" }], { model: "fable" });
    await mount(deps);
    expect(host.querySelector('[data-testid="transcript"]')).not.toBeNull();
    expect(host.textContent).toContain("check the build");
    expect(host.textContent).toContain("It builds.");
    expect(host.textContent).not.toContain("Orchestrator");
    expect(host.textContent?.toLowerCase()).not.toMatch(/\byou\b/);
    expect(host.querySelectorAll("header, [role=banner]")).toHaveLength(1);
  });

  it("keeps the classic rendering for the classic variant", async () => {
    const { deps } = makeDeps(talk, [{ tool_id: "t1", ok: true, preview: "x" }], { model: "fable" });
    await act(async () => { root.render(<Chat project="p" dock="pane" onDock={() => {}} onClose={() => {}} deps={deps} />); });
    await flush();
    expect(host.querySelector('[data-testid="transcript"]')).toBeNull();
    expect(host.textContent).toContain("Orchestrator");
  });

  it("keeps the model the session reported out of the header (#14515: the composer names it)", async () => {
    const { deps } = makeDeps(talk, [], { model: "fable" });
    await mount(deps);
    const status = host.querySelector("header");
    expect(status?.textContent).not.toContain("fable");
  });

  it("wires focus task metadata and the session branch into the header without using raw prompts", async () => {
    const { deps } = makeDeps([{ role: "user", blocks: [say("  Fix   the login\nform  ")] }], [], { model: "claude-opus-5-5", branch: "chat-checkout" });
    await mount(deps);
    expect(host.querySelector('header [title="p"]')).not.toBeNull();
    await mount(deps, { renderHeader: state => <SessionHeader project="p" session={null} state={state}
      card={{ id: 1, project: "p", title: "Raw captured operator text", summary: "Repair login validation", source: "capture", status: "doing" }} /> });
    const header = host.querySelector("header");
    expect(header?.querySelector('[title="p · Repair login validation"]')).not.toBeNull();
    expect(header?.textContent).not.toContain("Fix the login");
    expect(header?.textContent).not.toContain("Raw captured operator text");
    expect(header?.textContent).toContain("on chat-checkout");
    expect(header?.querySelector('[title="This chat\'s session works on branch chat-checkout"]')).not.toBeNull();
    expect(header?.textContent).not.toContain("Opus 5.5");
    expect(host.querySelector('[data-testid="chat-status"]')).toBeNull();
  });

  it("titles a claimed handoff from its task, never the kickoff or the next raw prompt (#16829)", async () => {
    handoffs = [{ project: "p", id: "handoff-1", state: "CLAIMED", task: "Repair usage accounting", claimantSessionId: "s1" }];
    const kickoff = "You have just taken over via handoff. Recap now per your instructions.";
    const { deps } = makeDeps([
      { role: "user", blocks: [say(kickoff)] },
      { role: "assistant", blocks: [say("Recap: the gate is green.")] },
      { role: "user", blocks: [say("Fix the usage read")] },
    ], []);
    await mount(deps);
    const header = host.querySelector("header");
    expect(header?.querySelector('[title="p"]')).not.toBeNull();
    expect(header?.textContent).not.toContain("Fix the usage read");
    await mount(deps, { renderHeader: state => <SessionHeader project="p" session={null} state={state} /> });
    expect(host.querySelector('header [title="p · Repair usage accounting"]')).not.toBeNull();
    expect(host.querySelector("header")?.textContent).not.toContain("Fix the usage read");
    expect(host.querySelector('header [title*="taken over via handoff"]')).toBeNull();
  });

  it("a session whose only prompt is the handoff kickoff is titled by its project alone (#16829)", async () => {
    const { deps } = makeDeps([{ role: "user", blocks: [say("You have just taken over via handoff. Recap now per your instructions.")] }], []);
    await mount(deps);
    const header = host.querySelector("header");
    expect(header?.querySelector('[title="p"]')).not.toBeNull();
    expect(header?.querySelector('[title*="taken over via handoff"]')).toBeNull();
  });

  it("shows what the session is doing in the header", async () => {
    const { deps } = makeDeps(talk, [], { status: "working" });
    await mount(deps);
    expect(host.querySelector('[data-testid="chat-status"]')?.textContent).toMatch(/working/i);
  });

  it("asks before handing off: Hand off, then Confirm handoff invokes handoff_now once with reason clicked", async () => {
    const { deps, calls } = makeDeps(talk, []);
    await mount(deps);
    expect(button("Confirm handoff")).toBeNull();
    await click(button("Hand off"));
    expect(button("Hand off")).toBeNull();
    expect(button("Cancel")).not.toBeNull();
    await click(button("Confirm handoff"));
    await flush();
    const sent = calls.filter(c => c.cmd === "handoff_now");
    expect(sent).toHaveLength(1);
    expect(sent[0].args).toEqual({ project: "p", reason: "clicked" });
  });

  it("Cancel backs out of a handoff without sending anything", async () => {
    const { deps, calls } = makeDeps(talk, []);
    await mount(deps);
    await click(button("Hand off"));
    await click(button("Cancel"));
    expect(button("Hand off")).not.toBeNull();
    expect(calls.some(c => c.cmd === "handoff_now")).toBe(false);
  });

  it("disables Hand off, with the reason on hover, when no live agent is behind the pane", async () => {
    const { deps } = makeDeps(talk, [], { status: "none" });
    await mount(deps);
    const hand = button("Hand off");
    expect(hand?.hasAttribute("disabled")).toBe(true);
    expect(hand?.getAttribute("title")).toContain("no orchestrator session is behind this pane");
  });

  it("offers no Hand off without a hosted pane, and no Hand off in a past session, where Back returns", async () => {
    const none = makeDeps(talk, [], { pane: false });
    await mount(none.deps);
    expect(button("Hand off")).toBeNull();
    let closed = 0;
    const past = makeDeps(talk, []);
    await mount(past.deps, { sessionId: "sess-1", onClose: () => { closed++; },
      renderHeader: state => <SessionHeader project="p" state={state}
        session={{ id: "sess-1", harness: "claude", title: "Stored build investigation", lastMessage: "", messageCount: 2, model: "", branch: "", updatedAt: 1, cwd: "/projects/p" }} /> });
    expect(button("Hand off")).toBeNull();
    expect(host.querySelector('header [title="p · Stored build investigation"]')).not.toBeNull();
    expect(host.querySelector("header")?.textContent).not.toContain("check the build");
    expect(host.querySelector('[data-testid="chat-status"]')).toBeNull();
    expect(button("Back")).not.toBeNull();
    await click(button("Back"));
    expect(closed).toBe(1);
  });
});

describe("returning to the chat lands at the newest turn (#16418)", () => {
  it("a scroll event for the app's own placement, after the content grew, is not a reader scrolling up", async () => {
    const { deps } = makeDeps([], []);
    await mount(deps);
    const el = host.querySelector<HTMLDivElement>(".overflow-y-auto");
    if (!el) throw new Error("transcript scroller missing");
    Object.defineProperty(el, "scrollHeight", { value: 1000, configurable: true });
    Object.defineProperty(el, "clientHeight", { value: 300, configurable: true });
    await act(async () => { window.dispatchEvent(new Event("resize")); });
    expect(el.scrollTop).toBe(1000);
    // Backfill lands before the browser delivers the scroll event for that placement.
    Object.defineProperty(el, "scrollHeight", { value: 1600, configurable: true });
    await act(async () => { el.dispatchEvent(new Event("scroll")); });
    expect(host.querySelector('[data-testid="latest-pill"]')).toBeNull();
    expect(localStorage.getItem("trantor.chat.scroll.p") ?? "").not.toMatch(/^\d+$/);
  });
});

describe("late layout never becomes a reading position (#16418)", () => {
  const size = (el: HTMLElement, height: number) => {
    Object.defineProperty(el, "scrollHeight", { value: height, configurable: true });
    Object.defineProperty(el, "clientHeight", { value: 826, configurable: true });
  };
  const open = async () => {
    const { deps } = makeDeps([], []);
    await mount(deps);
    const el = host.querySelector<HTMLDivElement>(".overflow-y-auto");
    if (!el) throw new Error("transcript scroller missing");
    size(el, 4009);
    await act(async () => { window.dispatchEvent(new Event("resize")); });
    await act(async () => { el.dispatchEvent(new Event("scroll")); });
    return el;
  };
  const scrollTo = async (el: HTMLElement, top: number) => {
    el.scrollTop = top;
    await act(async () => { el.dispatchEvent(new Event("scroll")); });
  };
  const pill = () => host.querySelector('[data-testid="latest-pill"]');

  // The heights and offsets the built app logged on a return to a long chat.
  it("returns to the newest turn when rows above the view settle in several steps", async () => {
    const el = await open();
    size(el, 4025);
    await scrollTo(el, 3060);
    expect(pill()).toBeNull();
    await scrollTo(el, 2900); // same height: the built app logged this one too
    expect(pill()).toBeNull();
    size(el, 4348);
    await scrollTo(el, 1057);
    expect(pill()).toBeNull();
    expect(el.scrollTop).toBe(4348);
    expect(localStorage.getItem("trantor.chat.scroll.p") ?? "").not.toMatch(/^\d+$/);
  });

  it.each(["wheel", READER_JUMP_EVENT])("still moves up on the reader's %s while the reply is growing", async input => {
    const el = await open();
    size(el, 4100);
    await act(async () => { el.dispatchEvent(new Event(input, { bubbles: true })); });
    await scrollTo(el, 2000);
    expect(pill()).not.toBeNull();
    expect(el.scrollTop).toBe(2000);
  });
});

describe("the Latest pill in the 2.0 shell", () => {
  const rows = (after: number, n: number) => JSON.stringify({
    project: "p", generation: 1, sessionId: "s1", after, total: after + n, results: [], meta: meta(""),
    turns: Array.from({ length: n }, (_, i) => ({ role: "assistant", blocks: [say(`line ${after + i}`)] })),
  });
  const scroller = () => {
    const el = host.querySelector<HTMLDivElement>(".overflow-y-auto");
    if (!el) throw new Error("transcript scroller missing");
    return el;
  };
  const pill = () => host.querySelector<HTMLButtonElement>('[data-testid="latest-pill"]');

  it("replaces the round button: hidden at the foot, Latest when scrolled up, N new as turns land, gone after a click", async () => {
    const scrolls = vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
    try {
      const { deps, handlers } = makeDeps([], []);
      await mount(deps);
      expect(pill()).toBeNull();
      const el = scroller();
      Object.defineProperty(el, "scrollHeight", { value: 1000, configurable: true });
      Object.defineProperty(el, "clientHeight", { value: 300, configurable: true });
      el.scrollTop = 100;
      await act(async () => { el.dispatchEvent(new Event("scroll")); });
      expect(pill()?.textContent).toBe("Latest");
      expect(host.querySelector('button[aria-label="Jump to latest"]')).toBe(pill());
      await act(async () => { for (const cb of handlers.get("chat-rows") ?? []) cb({ payload: rows(0, 2) }); });
      await flush();
      expect(pill()?.textContent).toBe("2 new");
      expect(pill()?.getAttribute("aria-label")).toContain("new messages below");
      await click(pill());
      expect(pill()).toBeNull();
    } finally {
      scrolls.mockRestore();
    }
  });
});
