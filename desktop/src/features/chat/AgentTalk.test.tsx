// @vitest-environment happy-dom
// #18959: the cards as a person meets them: folded, opened in place, long words, hidden, and read out loud.
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { emit } from "@tauri-apps/api/event";
import { Transcript, type TranscriptTalk } from "../../v2/chat/Transcript";
import { AgentTalkMenu } from "./AgentTalkMenu";
import { layoutTalk, said, type TalkMessage } from "./talkItems";
import { saveChatTalk, saveTalkStart, useChatTalk } from "./agentTalkPrefs";
import type { Turn } from "./streaming";
import { useAgentTalk } from "./useAgentTalk";
import { SessionsPage } from "../../v2/screens/Settings/SessionsPage";

// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const ME = "studio-mac:trantor", ASHER = "studio-mac:asher", KIMI = "kimi-23:trantor";
const T0 = new Date(2026, 11, 29, 17, 0).getTime(), at = (minute: number) => T0 + minute * 60_000;
const msg = (id: number, minute: number, from: string, to: string, text: string, more: Partial<TalkMessage> = {}): TalkMessage => ({ id, ts: at(minute), from, to, project: "", text, ...more });
const user = (minute: number, text: string): Turn => ({ role: "user", user_authored: true, ts: at(minute), blocks: [{ kind: "text", text }] });
const TURNS = [user(10, "Go"), user(20, "Can we check?"), user(40, "And now?")];
const AGENTS = new Map<string, string>();

let host: HTMLDivElement, root: Root;
beforeEach(() => {
  vi.useFakeTimers({ now: at(60), toFake: ["Date"] });
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value) });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => { root.unmount(); }); host.remove(); clearMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });
const show = (node: ReactNode) => act(async () => { root.render(node); });
const button = (label: string | RegExp) => [...document.querySelectorAll<HTMLButtonElement>("button")].find(b => [b.textContent, b.getAttribute("aria-label")].some(text => label instanceof RegExp ? label.test(text ?? "") : text === label));
const click = (label: string | RegExp) => act(async () => { const found = button(label); if (!found) throw new Error(`No button ${label}`); found.click(); });
const cards = () => [...host.querySelectorAll<HTMLElement>("[data-talk-card]")];
const ids = (el: Element) => [...el.querySelectorAll("[data-talk-message]")].map(row => Number(row.getAttribute("data-talk-message")));

function Chat({ messages, turns = TURNS }: { messages: TalkMessage[]; turns?: Turn[] }) {
  const mode = useChatTalk("trantor");
  const layout = layoutTalk(turns, messages.flatMap(m => said(m, ME) ?? []), true);
  const talk: TranscriptTalk = { layout, project: "trantor", hidden: mode === "hidden", view: { me: ME, agents: AGENTS, start: mode === "open" ? "open" : "folded" } };
  return <><AgentTalkMenu talk={layout} agents={AGENTS} project="trantor" shown={mode !== "hidden"} /><Transcript turns={turns} results={{}} talk={talk} /></>;
}
const TALK = [msg(1, 12, ASHER, ME, "Off."), msg(2, 16, ME, ASHER, "Thank you."),
  ...Array.from({ length: 6 }, (_, i) => msg(3 + i, 22 + i, i % 2 ? ME : ASHER, i % 2 ? ASHER : ME, `Word ${i}`)), msg(20, 30, KIMI, ME, "60 of 60 tests pass.")];

it("shows the newest card with its last words, the older as one line, in their places", async () => {
  await show(<Chat messages={TALK} />);
  const [old, last] = cards();
  expect(old.textContent).toMatch(/asher, 2 messages.*5:16/);
  expect(ids(old)).toEqual([]);
  expect(last.textContent).toMatch(/6 messages · 5:27/);
  expect(ids(last)).toEqual([8]);
  expect(last.querySelector("[data-talk-before]")?.textContent).toBe("asher: Word 4");
  expect(last.textContent).toContain("trantor to asher");
  const text = host.textContent ?? "";
  const places = ["Go", "asher, 2 messages", "Can we check?", "Word 5", "60 of 60", "And now?"].map(part => text.indexOf(part));
  expect(places).toEqual([...places].sort((a, b) => a - b));
  expect(places).not.toContain(-1);
  expect(document.querySelector('[aria-label="Open"]')).toBeNull();
});

it("opens in place, four at first, then the rest, and folds again; every control has a name and a state", async () => {
  await show(<Chat messages={TALK} />);
  expect(cards()[1].getAttribute("aria-label")).toMatch(/^Messages with asher, 6 messages, last at 5:27/);
  expect(button("Show the messages with asher")?.getAttribute("aria-expanded")).toBe("false");
  await click("Show the messages with asher");
  expect(ids(cards()[1])).toEqual([5, 6, 7, 8]);
  await click("Show 2 earlier");
  expect(ids(cards()[1])).toEqual([3, 4, 5, 6, 7, 8]);
  await click("Fold the messages with asher");
  expect(ids(cards()[1])).toEqual([8]);
  await click(/^Open 2 messages with asher/);
  expect(ids(cards()[0])).toEqual([1, 2]);
});

it("counts long words, shows them all on demand, and never takes them for a page", async () => {
  const long = ["<img src=x onerror=alert(1)>", "https://x.test/", ...Array.from({ length: 36 }, (_, i) => `line ${i}`)].join("\n");
  await show(<Chat messages={[msg(1, 22, ASHER, ME, long), msg(2, 23, KIMI, ME, long)]} />);
  expect(host.querySelector("[data-agent-talk] img, [data-agent-talk] a")).toBeNull();
  expect(host.querySelector("[data-talk-words]")?.textContent).toBe(long);
  const all = button("Show all, 38 lines");
  expect(all?.getAttribute("aria-expanded")).toBe("false");
  await click("Show all, 38 lines");
  expect(button("Show less")?.getAttribute("aria-expanded")).toBe("true");
});

it("says who waits and since when", async () => {
  await show(<Chat messages={[msg(1, 22, ASHER, ME, "Is something else using it?")]} />);
  expect(host.querySelector("[data-talk-waiting]")?.textContent).toMatch(/^Waits for trantor since 5:22/);
  await show(<Chat messages={[msg(1, 22, ASHER, ME, "Is something else using it?"), msg(2, 24, ME, ASHER, "No.")]} />);
  expect(host.querySelector("[data-talk-waiting]")).toBeNull();
});

it("shows a helper without colour or frame, one line when it is a status or an order to it", async () => {
  await show(<Chat messages={[msg(1, 22, KIMI, ME, "First\nSecond"), msg(2, 23, KIMI, ME, "reading the card", { kind: "status" }), msg(3, 24, ME, KIMI, "Contract\nbase: x")]} />);
  const [words, status, order] = [...host.querySelectorAll<HTMLElement>("[data-talk-helper]")];
  expect(cards()).toEqual([]);
  expect(words.textContent).toMatch(/kimi-23 helper · 5:22/);
  expect(status.querySelector("button")?.getAttribute("aria-expanded")).toBe("false");
  expect(order.textContent).toContain("to kimi-23Contract base: x");
});

it("lists who wrote how much, and its switch hides them behind one line with their number", async () => {
  await show(<Chat messages={TALK} />);
  await click("Agent messages, 9");
  expect([...document.querySelectorAll("[data-talk-person]")].map(row => row.textContent)).toEqual([expect.stringMatching(/asher8$/), expect.stringMatching(/kimi-23helper1$/)]);
  await act(async () => { document.querySelector<HTMLElement>('[role="menuitemcheckbox"]')?.click(); });
  expect(cards()).toEqual([]);
  expect(host.querySelectorAll("[data-talk-hidden]")).toHaveLength(1);
  expect(host.querySelector("[data-talk-hidden]")?.textContent).toContain("9 agent messages hidden");
  expect(button("Agent messages, 9, hidden")).toBeTruthy();
  await click("Show the agent messages in this chat");
  expect(cards()).toHaveLength(2);
});

it("starts as Settings says, and the chat's own switch wins", async () => {
  saveTalkStart("open");
  await show(<Chat messages={TALK} />);
  expect(cards().map(card => ids(card).length)).toEqual([2, 4]);
  await act(async () => saveTalkStart("hidden"));
  expect(cards()).toEqual([]);
  await act(async () => saveChatTalk("trantor", true));
  expect(cards().map(card => ids(card).length)).toEqual([0, 1]);
});

it("reads this session's messages once, takes new ones from the stream, and a cut one whole", async () => {
  const paths: string[] = [];
  const row = (id: number, text: string, more = {}) => ({ id, ts: at(id), type: "message", msgId: id, by: ASHER, toSession: ME, project: "asher", text, ...more });
  let rows = [row(1, "One")];
  mockIPC((cmd, args) => {
    if (cmd === "machine_id") return "studio-mac";
    if (cmd === "hub_for_project" || cmd === "project_hub") return "http://hub.test";
    if (cmd !== "hub_request") return null;
    // SAFETY: HubClient sends its path in every hub_request.
    const { path } = args as { path: string };
    paths.push(path);
    return { status: 200, body: JSON.stringify(path.startsWith("/events") ? { events: rows } : { peers: [] }) };
  }, { shouldMockEvents: true });
  function Reader({ on }: { on: boolean }) { return <>{useAgentTalk("trantor", on).messages.map(m => m.text).join(" | ")}</>; }
  const settle = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setTimeout(resolve, 0)); });
  await show(<Reader on={false} />); await settle();
  expect(paths).toEqual([]);
  await show(<Reader on />); await settle();
  const reads = () => paths.filter(path => path.startsWith("/events"));
  expect(host.textContent).toBe("One");
  expect(reads()).toEqual([`/events?type=message&session=${encodeURIComponent(ME)}&limit=2000`]);
  await act(async () => { await emit("hub-event", JSON.stringify(row(2, "Two"))); await emit("hub-event", JSON.stringify({ ...row(3, "Not ours"), toSession: "x:y" })); await emit("hub-event", JSON.stringify({ id: 9, ts: 1, type: "moved" })); });
  expect(host.textContent).toBe("One | Two");
  expect(reads()).toHaveLength(1);
  rows = [row(4, "Four, whole")];
  await act(async () => { await emit("hub-event", JSON.stringify(row(4, "Four", { cut: true }))); });
  await settle();
  expect(host.textContent).toBe("One | Two | Four, whole");
  expect(reads()).toHaveLength(2);
});

it("sets the start and the helpers' words in Settings", async () => {
  await show(<><SessionsPage query="agent messages" projects={[]} project="trantor" /><Chat messages={TALK} /></>);
  const start = [...host.querySelectorAll("select")].find(select => [...select.options].some(option => option.value === "hidden"));
  if (!start) throw new Error("No start in Settings");
  expect([...start.options].map(option => option.text)).toEqual(["Folded", "Open", "Hidden"]);
  await act(async () => { start.value = "hidden"; start.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(host.querySelector("[data-talk-hidden]")).not.toBeNull();
  const helpers = host.querySelector<HTMLElement>('[role="switch"][aria-label="Show words from helpers too"]');
  expect(helpers?.getAttribute("aria-checked")).toBe("true");
  await act(async () => { helpers?.click(); });
  expect(helpers?.getAttribute("aria-checked")).toBe("false");
});
