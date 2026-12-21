import { describe, expect, it } from "vitest";
import type { Card, Message } from "../../shared/api/client";
import { addressedToMe } from "../inbox/needsYou";
import { asksWaitingIn, sidecarAskCovered } from "./operatorAsks";

const now = Date.now();
const ask = (over: Partial<Message> = {}): Message => ({ id: 52923, ts: now - 60_000, from: "MacBook-Pro-M1:trantor", to: "owner",
  project: "permit-leads-platform", kind: "ask", text: "❓ ask on #42: Push main to GitHub now?", options: ["Push now", "Wait for review"],
  refs: [42], inboxQuestion: { state: "open" }, ...over });
const card = (over: Partial<Card> = {}): Card => ({ id: 42, project: "permit-leads-platform", title: "Push", status: "blocked", ...over });
const input = (messages: Message[], cards: Card[] = [card()]) => ({ messages, cards, holds: [], proposals: [], peers: [] });

describe("asksWaitingIn", () => {
  it("is the Inbox's needs-you rule, scoped to the project's questions", () => {
    // A later ask on the same card would supersede the first, so the others cite other cards.
    const other = ask({ id: 52924, project: "trantor", refs: [43] });
    const resolved = ask({ id: 52925, refs: [44], inboxQuestion: { state: "resolved", reason: "Answered" } });
    expect(asksWaitingIn(input([ask(), other, resolved]), "permit-leads-platform").map(item => item.key)).toEqual(["message-52923"]);
  });

  it("drops an ask whose card moved since the question, as the Inbox does", () => {
    const moved = card({ history: [{ from: "blocked", to: "doing", ts: now + 1 }] });
    expect(asksWaitingIn(input([ask()], [moved]), "permit-leads-platform")).toEqual([]);
  });
});

describe("sidecarAskCovered", () => {
  it("is true only when an open ask carries the sidecar's question", () => {
    expect(sidecarAskCovered([ask()], "Push main to GitHub now?")).toBe(true);
    expect(sidecarAskCovered([ask()], "  Push main to GitHub now?  ")).toBe(true);
    expect(sidecarAskCovered([ask()], "Which sha is the base?")).toBe(false);
    expect(sidecarAskCovered([], "Push main to GitHub now?")).toBe(false);
    expect(sidecarAskCovered([ask()], undefined)).toBe(false);
    expect(sidecarAskCovered([ask()], "   ")).toBe(false);
  });
});

describe("addressedToMe", () => {
  it("keeps the exact-recipient mailbox and the operator questions the hub routed here", () => {
    expect(addressedToMe({ to: "sasha@mac" }, "sasha@mac")).toBe(true);
    expect(addressedToMe({ to: "owner", kind: "ask" }, "sasha@mac")).toBe(true);
    expect(addressedToMe({ to: "person:sasha", kind: "ask" }, "sasha@mac")).toBe(true);
  });

  it("still leaves a broadcast, another session's mail and non-asks out", () => {
    expect(addressedToMe({ to: "all", kind: "ask" }, "sasha@mac")).toBe(false);
    expect(addressedToMe({ to: "codex-3:trantor", kind: "ask" }, "sasha@mac")).toBe(false);
    expect(addressedToMe({ to: "owner" }, "sasha@mac")).toBe(false);
    expect(addressedToMe({ to: "owner", kind: "status" }, "sasha@mac")).toBe(false);
    expect(addressedToMe({ to: "person:" }, "sasha@mac")).toBe(false);
  });
});
