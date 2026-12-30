// @vitest-environment happy-dom
// #17577: an orchestrator's relay_ask to the operator is answerable in Chat — the Inbox's own
// question with its quick answers or a reply — and answering it there is the reply the Inbox sends,
// so the ask leaves Chat, the open-ask links and every needs-you count on the same answer.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { Chat, type ChatDeps } from "./Chat";
import { ANSWERED_NOTE_MS, DISMISSED_TEXT } from "./operatorAsks";
import type { Turn } from "./streaming";
import { openAsksFor } from "../inbox/openAsks";
import type { Message } from "../../shared/api/client";
import { hasAnswered, markAnswered } from "../../shared/seen";
import { ChatLinks } from "../../v2/chat/LinkContext";
import type { OpenLinkDeps } from "../../v2/shell/openLink";
import { takeInboxItem } from "../../v2/shell/inboxIntent";

// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ORCH = "mac-studio:p";
const QUESTION = "Push main to GitHub now?";

/** What #17578 delivers: the ask keeps its stored addressee and carries the hub's open state. */
const ask = (id: number): Message => ({ id, ts: Date.now() - 60_000, from: ORCH, to: "owner", project: "p", kind: "ask",
  text: `❓ ask on #42: ${QUESTION}`, options: ["Push now", "Wait for review"], refs: [42], inboxQuestion: { state: "open" } });

type Sent = { from: string; to: string; text: string; project?: string; re?: number };

type Delivered = { session: string; upTo: number };

/** A hub behind the real HubClient: /inbox holds the asks, /send records the reply. */
function fakeHub(messages: Message[]) {
  const sent: Sent[] = [];
  const delivered: Delivered[] = [];
  const hub = { messages, sent, delivered, refuseSend: false };
  mockIPC((cmd, args) => {
    // SAFETY: mockIPC types args as unknown; each command below is invoked with its named arguments.
    const named = (args ?? {}) as { path?: string; method?: string; body?: string };
    if (cmd === "hub_for_project") return "http://hub.test";
    if (cmd === "identity_name") return "sasha@mac";
    if (cmd === "handoff_states") return [];
    if (cmd === "plugin:event|listen") return 1;
    if (cmd !== "hub_request") return null;
    const route = (named.path ?? "").split("?")[0];
    if (named.method === "POST" && route === "/send") {
      if (hub.refuseSend) return { status: 500, body: JSON.stringify({ error: "hub is restarting" }) };
      hub.sent.push(JSON.parse(named.body ?? "{}"));
      return { status: 200, body: JSON.stringify({ ok: true, id: 52930 }) };
    }
    if (named.method === "POST" && route === "/delivered") {
      hub.delivered.push(JSON.parse(named.body ?? "{}"));
      return { status: 200, body: JSON.stringify({ ok: true }) };
    }
    const body = route === "/inbox" ? { messages: hub.messages, cursor: 0 }
      : route === "/tasks" ? { tasks: [{ id: 42, project: "p", title: "Push", status: "blocked" }] }
      : route === "/peers" ? { peers: [] }
      : route === "/proposals" ? { proposals: [], pendingCount: 0 }
      : route === "/intake" ? { tickets: [] } : { events: [] };
    return { status: 200, body: JSON.stringify(body) };
  });
  return hub;
}

type Handler = (ev: { payload: unknown }) => void;
type Answered = string | string[] | { current: number; generation: number; binding: object } | null;
/** The chat's own seams over a fixed transcript; the heavy children render nothing. */
function makeDeps(turns: Turn[], seat = "orchestrator") {
  const handlers = new Map<string, Handler[]>();
  const meta = { model: "", version: "", branch: "", context: { tokens: null, window: 0, frac: null } };
  // SAFETY: Chat types each invoke by the command it sends; each fake below answers that command's own shape.
  const answer = <T,>(value: Answered): T => value as T;
  const deps: ChatDeps = {
    invoke: <T,>(cmd: string): Promise<T> => {
      if (cmd === "orchestrator_chat") return Promise.resolve(answer<T>(JSON.stringify([turns, [], turns.length, meta, []])));
      if (cmd === "chat_watch") return Promise.resolve(answer<T>({ current: turns.length, generation: 1,
        binding: { project: "p", machine: "mac", seat, sessionId: "s1", pane: "surf1", worktree: "/projects/p" } }));
      if (cmd === "orchestrator_status" || cmd === "wake_in_progress") return Promise.resolve(answer<T>(cmd === "wake_in_progress" ? [] : "idle"));
      return Promise.resolve(answer<T>(null));
    },
    listen: <T,>(event: string, cb: (ev: { payload: T }) => void) => {
      // SAFETY: the container erases the payload type; each fire below sends exactly what Chat's own decode expects.
      handlers.set(event, [...(handlers.get(event) ?? []), cb as Handler]);
      return Promise.resolve(() => {});
    },
    orchestratorOf: async () => ({ project: "p", agent: "orch", surface: "surf1", kind: "orch" }),
    answerAtSession: async () => {},
    Composer: () => null,
    TerminalPane: () => null,
  };
  return { deps, handlers };
}

function linkDeps() {
  const went: string[] = [];
  const deps: OpenLinkDeps = {
    navigate: (screen, project) => { went.push(`${screen}:${project ?? ""}`); },
    openUrl: url => { went.push(`url:${url}`); },
    revealExternalPath: () => {},
    setIntent: () => {},
    openCard: (_project, id) => { went.push(`card:${id}`); },
    resolvePath: async (_project, raw) => ({ path: raw, dir: false, inside: true }),
  };
  return { deps, went };
}

/** An orchestrator reply that names its ask the way relay_ask reports it. */
const prose = (id: number): Turn[] => [{ role: "assistant", blocks: [{ kind: "text",
  text: `I also filed the push question (ask #${id}). Answer it here or in your Inbox.` }], ts: 1000 }];

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove(); clearMocks(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks();
});

const settle = () => act(async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
  await new Promise(resolve => setTimeout(resolve, 0));
  for (let i = 0; i < 12; i++) await Promise.resolve();
});

const mount = async (turns: Turn[], extra: Partial<Parameters<typeof Chat>[0]> = {}) => {
  const { deps, handlers } = makeDeps(turns, extra.seat);
  const links = linkDeps();
  await act(async () => {
    root.render(<ChatLinks project="p" navigate={links.deps.navigate} deps={links.deps}>
      <Chat project="p" dock="pane" variant="v2" onDock={() => {}} onClose={() => {}} deps={deps} {...extra} />
    </ChatLinks>);
  });
  await settle();
  return { handlers, went: links.went };
};

/** The session's sidecar relay_ask: the same question Chat used to print without controls. */
const sidecar = (handlers: Map<string, Handler[]>) => act(async () => {
  for (const cb of handlers.get("orch-ask") ?? []) {
    cb({ payload: { project: "p", session_id: "s1", tool_use_id: "toolu_RELAY", open: true, visible: true, ts: Date.now(), kind: "relay_ask",
      ask: { question: QUESTION, options: [], multi: false },
      questions: [{ header: "ask", question: QUESTION, multiSelect: false, options: [] }] } });
  }
});

const card = () => host.querySelector('[data-testid="operator-ask"]');
const button = (label: string) => [...host.querySelectorAll<HTMLButtonElement>('[data-testid="operator-ask"] button')].find(b => b.textContent === label) ?? null;
const click = (el: Element | null) => act(async () => { if (el instanceof HTMLElement) el.click(); });
const type = (value: string) => act(async () => {
  const input = host.querySelector<HTMLInputElement>('[data-testid="operator-ask"] input');
  if (!input) throw new Error("Missing reply box");
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
});
const submit = () => act(async () => {
  const form = host.querySelector('[data-testid="operator-ask"] form');
  if (!form) throw new Error("Missing reply form");
  form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
});
const proseLink = () => host.querySelector('[data-markdown] a');

describe("OperatorAsk in Chat", () => {
  it("shows the operator's ask with its quick answers and a reply box, and the sidecar's bare copy yields to it", async () => {
    fakeHub([ask(52923)]);
    const { handlers } = await mount(prose(52923));
    expect(card()?.textContent).toContain(QUESTION);
    expect([...host.querySelectorAll('[aria-label="Quick answers"] button')].map(b => b.textContent)).toEqual(["Push now", "Wait for review"]);
    expect(host.querySelector('[data-testid="operator-ask"] input')?.getAttribute("aria-label")).toBe("Answer orchestrator");
    expect(host.querySelector('[data-testid="ask-card"]')).toBeNull();

    expect(handlers.has("orch-ask")).toBe(true);
    await sidecar(handlers);
    expect(card()).not.toBeNull();
    expect(host.querySelector('[data-testid="ask-card"]')).toBeNull();
    expect(host.textContent?.split(QUESTION).length).toBe(2);
  });

  it("keeps the sidecar's bare question when the bus has not delivered the ask", async () => {
    fakeHub([]);
    const { handlers } = await mount([]);
    await sidecar(handlers);
    expect(host.querySelector('[data-testid="ask-card"]')?.textContent).toContain(QUESTION);
    expect(card()).toBeNull();
  });

  it("a quick answer is the Inbox's reply: it clears the ask in Chat, the links and the delivery ledger", async () => {
    const hub = fakeHub([ask(52924)]);
    const { went } = await mount(prose(52924));
    expect(openAsksFor("p").map(open => open.id)).toEqual([52924]);
    const link = proseLink();
    expect(link?.getAttribute("data-link-kind")).toBe("ask");
    expect(link?.textContent).toBe("#52924");
    expect(link?.getAttribute("title")).toBe("Answer ask #52924 in your Inbox");
    await click(link);
    expect(takeInboxItem()).toBe("message-52924");
    expect(went).toEqual(["inbox:"]);

    await click(button("Push now"));
    await settle();
    expect(hub.sent).toEqual([{ from: "sasha@mac", to: ORCH, text: "Push now", project: "p", re: 52924 }]);
    expect(hub.delivered).toEqual([{ session: "sasha@mac", upTo: 52924 }]);
    expect(hasAnswered(52924)).toBe(true);
    expect(card()).toBeNull();
    expect(openAsksFor("p")).toEqual([]);
    expect(host.querySelector('[data-testid="operator-ask-answered"]')?.textContent).toContain("Answered orchestrator: Push now");
    // With the ask answered, the id in the prose is a plain card id again.
    expect(proseLink()?.getAttribute("data-link-kind")).toBe("card");
    expect(host.querySelector('[data-markdown] a')?.getAttribute("title")).toBe("Open card #52924");
  });

  const wrote = (id: number, ts: number): Turn[] => [...prose(id), { role: "user", blocks: [{ kind: "text", text: "No, put it back" }], ts }];

  // #17760: a settled question kept "Yes, delete the two records" one click away for half an hour.
  it("shows another project's question in that project's colour, and never folds it", async () => {
    const hub = fakeHub([{ ...ask(52941), from: "mac-studio:asher", text: "May I start <b>one</b> simulator? https://x.test" }]);
    await mount([{ role: "user", user_authored: true, blocks: [{ kind: "text", text: "Later." }], ts: Date.now() }]);
    expect(card()?.getAttribute("data-other-project")).toBe("asher");
    expect(card()?.hasAttribute("data-folded")).toBe(false);
    expect(card()?.textContent).toContain("Asks you");
    expect(card()?.textContent).toContain("May I start <b>one</b> simulator?");
    expect(card()?.querySelector("a, b")).toBeNull();
    await click(button("Push now"));
    await settle();
    expect(hub.sent).toEqual([{ from: "sasha@mac", to: "mac-studio:asher", text: "Push now", project: "p", re: 52941 }]);
    expect(card()).toBeNull();
  });

  it("folds once the operator has written in the chat, with no answer left to press by mistake", async () => {
    fakeHub([ask(52931)]);
    await mount(wrote(52931, Date.now()));
    expect(card()?.hasAttribute("data-folded")).toBe(true);
    expect(card()?.textContent).toContain(`Still waiting for your answer${QUESTION}`);
    expect(button("Push now")).toBeNull();
    expect(host.querySelector('[data-testid="operator-ask"] input')).toBeNull();
    await click(button("Show"));
    expect(button("Push now")).not.toBeNull();
  });

  // Answering the first question woke the session, and that wake-up folded all the others.
  it("keeps the other questions open when an answer or a nudge wakes the session", async () => {
    fakeHub([ask(52935), ask(52936)]);
    const wake = '<cross-session-message from="trantor:wake">\nYour Trantor bus inbox has unread message ids #1.\n</cross-session-message>';
    const nudge = `Another Claude session sent a message:\n${wake.replace("trantor:wake", "uds:/tmp/a.sock")}\n\nThis came from another Claude session — not typed by your user.`;
    await mount([...prose(52935), ...[wake, nudge].map((text): Turn => ({ role: "user", blocks: [{ kind: "text", text }], ts: Date.now() }))]);
    const cards = [...host.querySelectorAll('[data-testid="operator-ask"]')];
    expect(cards).toHaveLength(2);
    expect(cards.filter(one => one.hasAttribute("data-folded"))).toHaveLength(0);
  });

  // The card opened behind the message box and only moved up when the next line of the chat arrived.
  it("brings the whole question into view on Show, at the end of the chat and further up", async () => {
    fakeHub([ask(52934)]);
    const watched: Element[] = [];
    vi.stubGlobal("ResizeObserver", class { observe(el: Element) { watched.push(el); } unobserve() {} disconnect() {} });
    const near = vi.fn();
    vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(near);
    await mount(wrote(52934, Date.now()));
    expect(watched.some(el => el.contains(card()) && el.matches("[data-chat-cards]"))).toBe(true);
    const box = host.querySelector<HTMLElement>("[data-chat-cards]")!.parentElement!;
    let top = 400;
    Object.defineProperties(box, {
      clientHeight: { configurable: true, get: () => 300 }, scrollHeight: { configurable: true, get: () => button("Push now") ? 860 : 700 },
      scrollTop: { configurable: true, get: () => top, set: (value: number) => { top = value; } },
    });
    await click(button("Show"));
    expect(top).toBe(860);
    expect(near).not.toHaveBeenCalled();
  });

  it("stays open for a question asked after the operator's last message", async () => {
    fakeHub([ask(52932)]);
    await mount(wrote(52932, Date.now() - 120_000));
    expect(card()?.hasAttribute("data-folded")).toBe(false);
    expect(button("Push now")).not.toBeNull();
  });

  it("X dismisses it everywhere, says it is no answer, and does not wake the asker", async () => {
    const hub = fakeHub([ask(52933)]);
    await mount(prose(52933));
    await click(host.querySelector('button[aria-label="Dismiss question"]'));
    await settle();
    expect(hub.sent).toEqual([{ from: "sasha@mac", to: ORCH, text: DISMISSED_TEXT, project: "p", re: 52933, wake: false }]);
    expect(DISMISSED_TEXT).toContain("neither a yes nor a no");
    expect(card()).toBeNull();
    expect(openAsksFor("p")).toEqual([]);
    expect(hasAnswered(52933)).toBe(true);
    expect(host.querySelector('[data-testid="operator-ask-answered"]')).toBeNull();
  });

  it("keeps the question and says why when dismissing fails", async () => {
    const hub = fakeHub([ask(52934)]);
    hub.refuseSend = true;
    await mount(prose(52934));
    await click(host.querySelector('button[aria-label="Dismiss question"]'));
    await settle();
    expect(card()?.querySelector('[role="alert"]')?.textContent).toContain("Could not dismiss");
    expect(button("Push now")).not.toBeNull();
  });

  it("the Answered line stays only long enough to confirm the click", async () => {
    fakeHub([ask(52931)]);
    await mount([]);
    vi.useFakeTimers();
    await click(button("Push now"));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    const note = () => host.querySelector('[data-testid="operator-ask-answered"]');
    expect(note()).not.toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(ANSWERED_NOTE_MS - 1); });
    expect(note()).not.toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(note()).toBeNull();
  });

  it("a reply in the operator's own words takes the same path", async () => {
    const hub = fakeHub([ask(52925)]);
    await mount([]);
    expect(button("Answer")?.disabled).toBe(true);
    await type("Push after the call");
    await submit();
    await settle();
    expect(hub.sent).toEqual([{ from: "sasha@mac", to: ORCH, text: "Push after the call", project: "p", re: 52925 }]);
    expect(card()).toBeNull();
  });

  it("a refused send keeps the ask and says why", async () => {
    const hub = fakeHub([ask(52926)]);
    hub.refuseSend = true;
    await mount([]);
    await click(button("Push now"));
    await settle();
    expect(hub.sent).toEqual([]);
    expect(hub.delivered).toEqual([]);
    expect(hasAnswered(52926)).toBe(false);
    expect(card()).not.toBeNull();
    expect(host.querySelector('[data-testid="operator-ask"] [role="alert"]')?.textContent).toContain("500");
  });

  it("drops an ask answered anywhere else, as the Inbox does", async () => {
    fakeHub([ask(52927)]);
    await mount([]);
    expect(card()).not.toBeNull();
    await act(async () => { markAnswered(52927); });
    expect(card()).toBeNull();
    expect(openAsksFor("p")).toEqual([]);
  });

  it("mounts nothing in a session history or a seat's chat", async () => {
    fakeHub([ask(52928)]);
    await mount([], { sessionId: "s1" });
    expect(card()).toBeNull();
    await act(async () => { root.unmount(); });
    root = createRoot(host);
    await mount([], { seat: "codex-8" });
    expect(card()).toBeNull();
    expect(openAsksFor("p")).toEqual([]);
  });
});
