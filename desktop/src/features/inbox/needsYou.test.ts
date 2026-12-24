import { describe, expect, it } from "vitest";
import { makeInboxItems, needsYouItems, splitStaleItems } from "./needsYou";
import type { Card, Message } from "../../shared/api/client";

const now = Date.now();
const ask = (over: Partial<Message> = {}): Message => ({ id: 1, ts: now, from: "seat:demo", to: "owner",
  project: "demo", kind: "ask", text: "Choose a release target?", refs: [10], ...over });
const card = (over: Partial<Card> = {}): Card => ({ id: 10, project: "demo", status: "blocked", title: "Release", ...over });
const items = (messages: Message[], cards: Card[] = [card()]) => makeInboxItems({ messages, cards, holds: [], proposals: [], peers: [] });

describe("operator Inbox contract", () => {
  it("excludes the three demo-capture notice cases", () => {
    const notices = [
      ask({ id: 1, from: "glm:demo-capture", to: "orch:demo-capture", kind: "delivery", text: "Reply to the overseer notice: checked; can you review?" }),
      ask({ id: 2, from: "hub", to: "orch:demo-capture", kind: "alert", text: "HOLLOW #17268: where is the verified SHA?" }),
      ask({ id: 3, from: "overseer", to: "orch:demo-capture", kind: "alert", text: "OVERSEER same-project-sessions: which session owns the work?" }),
    ];
    expect(items(notices)).toEqual([]);
    expect(items(notices.map(message => ({ ...message, to: "owner" })))).toEqual([]);
  });
  it("admits only explicit owner/person asks from an already scoped mailbox", () => {
    expect(items([ask(), ask({ id: 2, to: "person:operator" })])).toHaveLength(2);
    for (const to of ["all", "recorder", "orch:demo", "person:"]) expect(items([ask({ to })])).toEqual([]);
    for (const kind of [undefined, "status", "alert", "receipt", "delivery"]) expect(items([ask({ kind })])).toEqual([]);
  });
  it("keeps only pending operator approvals", () => {
    const input = { messages: [], cards: [card({ needsApproval: true, status: "done" })], peers: [],
      proposals: [{ id: 2, project: "demo", session: "seat", scope: "deploy", condition: "ready", exclusions: "prod", ts: now, status: "approved" as const }],
      holds: [{ id: 3, project: "demo", session: "seat", other: "other", file: "a.ts", ts: now, status: "go" as const }] };
    expect(makeInboxItems(input)).toEqual([]);
    expect(makeInboxItems({ ...input, proposals: [{ ...input.proposals[0], status: "pending" }],
      holds: [{ ...input.holds[0], status: "pending" }], cards: [card({ needsApproval: true })] })).toHaveLength(3);
  });
  it("keeps a question through card movement, including a move back to blocked", () => {
    const moved = card({ history: [{ from: "blocked", to: "doing", ts: now + 1 }, { from: "doing", to: "blocked", ts: now + 2 }] });
    expect(needsYouItems(items([ask()], [moved]))).toHaveLength(1);
    expect(needsYouItems(items([ask()], [card({ history: [{ from: "doing", to: "blocked", ts: now }] })]))).toHaveLength(1);
  });
  it("uses authoritative hub resolution when the board is slim", () => {
    expect(needsYouItems(items([ask({ inboxQuestion: { state: "resolved", reason: "Answered" } })]))).toEqual([]);
  });
  it("does not supersede a question with a notice or another subject", () => {
    expect(needsYouItems(items([ask(), ask({ id: 2, kind: "status" })]))).toHaveLength(1);
    expect(needsYouItems(items([ask(), ask({ id: 2, refs: [11] })]))).toHaveLength(2);
  });
  it("puts a question the hub calls stale in Stale, but keeps an old open one", () => {
    const old = ask({ ts: now - 25 * 3600_000 });
    expect(splitStaleItems(items([{ ...old, inboxQuestion: { state: "stale", reason: "Expired" } }], [])).stale).toHaveLength(1);
    expect(needsYouItems(items([old]))).toHaveLength(1);
  });
});
