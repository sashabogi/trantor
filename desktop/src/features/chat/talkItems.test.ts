// #18959: which messages a person reads, which are one card, and where they stand. All on a fixed clock.
import { describe, expect, it } from "vitest";
import type { HubEvent } from "../../shared/api/client";
import { keepLayout, layoutTalk, mergeTalk, said, talkMessage, type Said, type TalkMessage } from "./talkItems";
import type { Turn } from "./streaming";

const ME = "studio-mac:trantor", ASHER = "studio-mac:asher", KIMI = "kimi-23:trantor";
const at = (minute: number) => Date.parse("2026-12-29T17:00:00Z") + minute * 60_000;
let id = 0;
const msg = (minute: number, from: string, to: string, text: string, more: Partial<TalkMessage> = {}): TalkMessage => ({ id: ++id, ts: at(minute), from, to, project: from.split(":")[1], text, ...more });
const see = (...messages: TalkMessage[]): Said[] => messages.flatMap(m => said(m, ME) ?? []);
const user = (minute: number, text: string, authored = true): Turn => ({ role: "user", user_authored: authored, ts: at(minute), blocks: [{ kind: "text", text }] });
const reply = (minute: number, text: string): Turn => ({ role: "assistant", ts: at(minute), blocks: [{ kind: "text", text }] });
const tool = (minute: number): Turn => ({ role: "assistant", ts: at(minute), blocks: [{ kind: "tool", tool: "Bash", tool_id: `t${minute}`, text: "ls" }] });
const wake = (minute: number) => user(minute, '<cross-session-message from="trantor:wake">Your Trantor bus inbox has unread message ids #1.</cross-session-message>', false);
const places = (turns: Turn[], messages: Said[], helpers = true) => [...layoutTalk(turns, messages, helpers).after].map(([after, items]) =>
  [after, items.map(item => item.kind === "card" ? `${item.partner} ${item.messages.length}` : `helper ${item.partner}`)]);

describe("which messages a person reads", () => {
  it("leaves out the machinery: receipts, extensions, duty, the hub, broadcasts, people", () => {
    expect(see(
      msg(1, KIMI, ME, "✅ kimi-23 finished", { kind: "receipt" }),
      msg(1, KIMI, ME, "⏳ kimi-23:trantor turn extended +10m (1/4) — alive", { kind: "status" }),
      msg(1, "claude:trantor-duty", ME, "Patrol: all quiet"), msg(1, "hub:duty", ME, "undelivered"),
      msg(1, KIMI, "all", "ready", { kind: "status" }), msg(1, ME, "owner", "May I?", { kind: "ask" }), msg(1, "ios-iphone", ME, "yes"), msg(1, ME, "person:7", "Hi"),
      msg(1, "codex-1:asher", "kimi-2:asher", "not ours"),
    ).map(m => m.partner)).toEqual([]);
  });
  it("keeps a receipt that says something went wrong, as a status", () => {
    expect(see(msg(1, KIMI, ME, "⛔ your contract is PARKED on kimi-23", { kind: "receipt" }))).toMatchObject([{ helper: true, status: true }]);
  });
  it("reads the hub's rows, old ones without a kind too", () => {
    const row = { id: 9, ts: 5, type: "message", msgId: 4, by: KIMI, toSession: ME, project: "trantor", text: "done" } satisfies HubEvent;
    expect(talkMessage(row, ME)).toEqual({ id: 4, ts: 5, from: KIMI, to: ME, project: "trantor", text: "done" });
    expect(talkMessage({ ...row, covers: [1] }, ME)?.kind).toBe("receipt");
    expect(talkMessage({ ...row, toSession: "all" }, ME)).toBeNull();
    expect(talkMessage({ ...row, type: "moved" }, ME)).toBeNull();
  });
  it("lets whole words replace the cut ones, never the other way, and keeps an unchanged list", () => {
    const cut = msg(1, ASHER, ME, "start", { cut: true }), whole = { ...cut, text: "start and end", cut: undefined };
    const list = mergeTalk([], [cut], 10), full = mergeTalk(list, [whole], 10);
    expect(full.map(m => m.text)).toEqual(["start and end"]);
    expect(mergeTalk(full, [cut], 10)).toBe(full);
    expect(mergeTalk(full, [msg(2, ASHER, ME, "b"), msg(3, ASHER, ME, "c")], 2).map(m => m.text)).toEqual(["b", "c"]);
  });
});

describe("where they stand", () => {
  it("makes messages in a row one card, across tools and nudges, and a new one after words", () => {
    const messages = see(msg(12, ASHER, ME, "Off."), msg(16, ME, ASHER, "Thank you."), msg(24, ASHER, ME, "Slow line?"), msg(26, ME, ASHER, "Direct again."), msg(30, KIMI, ME, "60 of 60"));
    const turns = [user(10, "Go"), wake(12.5), tool(13), tool(17), user(20, "Joe?"), reply(21, "Full."), wake(24.5), tool(25), tool(27)];
    expect(places(turns, messages)).toEqual([[2, [`${ASHER} 2`]], [7, [`${ASHER} 2`]], [8, [`helper ${KIMI}`]]]);
    expect(places(turns, messages, false)).toEqual([[2, [`${ASHER} 2`]], [7, [`${ASHER} 2`]]]);
  });
  it("splits a card where another agent wrote in between", () => {
    const messages = see(msg(1, ASHER, ME, "a"), msg(2, "studio-mac:ibkr", ME, "b"), msg(3, ASHER, ME, "c"));
    expect(places([user(0, "Go")], messages)).toEqual([[0, [`${ASHER} 1`, "studio-mac:ibkr 1", `${ASHER} 1`]]]);
  });
  it("leaves out what is older than the transcript, and everything while no turn has a time", () => {
    const messages = see(msg(1, ASHER, ME, "old"), msg(9, ASHER, ME, "new"));
    expect(places([user(5, "Go")], messages)).toEqual([[0, [`${ASHER} 1`]]]);
    expect(places([{ role: "user", blocks: [{ kind: "text", text: "Go" }] }], messages)).toEqual([]);
  });
  it("counts who wrote how much, other projects first", () => {
    const layout = layoutTalk([user(0, "Go")], see(msg(1, KIMI, ME, "x"), msg(2, KIMI, ME, "y"), msg(3, ASHER, ME, "z")), true);
    expect(layout).toMatchObject({ count: 3, people: [{ partner: ASHER, count: 1 }, { partner: KIMI, count: 2, helper: true }] });
  });
});

describe("who waits for an answer", () => {
  const waiting = (...messages: TalkMessage[]) => [...layoutTalk([user(0, "Go")], see(...messages), true).after.values()].flat().map(item => item.kind === "card" ? item.waiting?.ts ?? null : null);
  it("says so from the first open question until the other side writes back", () => {
    expect(waiting(msg(1, ASHER, ME, "Is something using it?"), msg(2, ASHER, ME, "Still slow."))).toEqual([at(1)]);
    expect(waiting(msg(1, ASHER, ME, "Is something using it?"), msg(3, ME, ASHER, "No."))).toEqual([null]);
    expect(waiting(msg(1, ME, ASHER, "Can you stop?", { kind: "ask" }))).toEqual([at(1)]);
  });
  it("does not take a link, a plain word or a message that needs no answer for a question", () => {
    expect(waiting(msg(1, ASHER, ME, "See https://x.test/?a=1 please"))).toEqual([null]);
    expect(waiting(msg(1, ASHER, ME, "All good?", { quiet: true }))).toEqual([null]);
  });
});

it("keeps every card that did not change, so a new message draws one card", () => {
  const turns = [user(0, "Go"), user(10, "More")], first = see(msg(1, ASHER, ME, "a"), msg(11, ASHER, ME, "b"));
  const old = layoutTalk(turns, first, true), next = keepLayout(old, layoutTalk([...turns, tool(12)], [...first, ...see(msg(13, ME, ASHER, "c"))], true));
  expect(next.after.get(0)).toBe(old.after.get(0));
  expect(next.after.get(2)?.[0]).toMatchObject({ key: old.newest, messages: [{ text: "b" }, { text: "c" }] });
  expect(next.count).toBe(3);
});

it("lays out 2,000 turns with 500 messages well inside one frame", () => {
  const turns = Array.from({ length: 2000 }, (_, i) => i % 4 === 0 ? user(i, `Prompt ${i}`) : i % 4 === 3 ? reply(i, `Reply ${i}`) : tool(i));
  const messages = see(...Array.from({ length: 500 }, (_, i) => msg(i * 4 + 1.5, i % 2 ? ME : ASHER, i % 2 ? ASHER : ME, `Message ${i}?`)));
  layoutTalk(turns, messages, true);
  const from = performance.now();
  const layout = layoutTalk(turns, messages, true);
  expect(layout.count).toBe(500);
  expect(performance.now() - from).toBeLessThan(16);
});
