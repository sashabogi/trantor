import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Card, FileHold, Message, Peer, Proposal } from "./api/client";
import {
  ATTENTION_ORDER,
  attentionOf,
  compareAttention,
  isPendingAskMessage,
  latestCardForSeat,
  markSeatSeen,
  onAttentionSeenChange,
  rankFleetSeats,
  resetSeenSeats,
  seatSeenAt,
  sortByAttention,
  waitingSeats,
} from "./attention";
import { markAnswered, markSeen } from "./seen";
import { makeInboxItems, needsYouItems } from "../v2/screens/Inbox/model";

const NOW = 1_800_000_000_000;

describe("attentionOf", () => {
  it("classifies every needs-you condition ahead of done, working and idle", () => {
    expect(attentionOf({ pendingHold: true, status: "working", ts: 100 })).toMatchObject({ rank: "needs-you", reason: "pending-hold", order: 0, ts: 100 });
    expect(attentionOf({ pendingProposal: true, status: "idle", ts: 200 })).toMatchObject({ rank: "needs-you", reason: "pending-proposal", order: 0 });
    expect(attentionOf({ pendingApproval: true, status: "working" })).toMatchObject({ rank: "needs-you", reason: "pending-approval", order: 0 });
    expect(attentionOf({ pendingAsk: true, status: "working" })).toMatchObject({ rank: "needs-you", reason: "pending-ask", order: 0 });
    expect(attentionOf({ permissionPrompt: true })).toMatchObject({ rank: "needs-you", reason: "permission-prompt", order: 0 });
    expect(attentionOf({ status: "blocked" })).toMatchObject({ rank: "needs-you", reason: "permission-prompt", order: 0 });
    expect(attentionOf({ status: "blocked: waiting on approval" })).toMatchObject({ rank: "needs-you", reason: "permission-prompt", order: 0 });
    expect(attentionOf({ presence: "needs-you" })).toMatchObject({ rank: "needs-you", reason: "permission-prompt", order: 0 });
    expect(attentionOf({ cardStatus: "blocked", status: "working" })).toMatchObject({ rank: "needs-you", reason: "card-blocked", order: 0 });
    expect(attentionOf({ cardStatus: "failed", status: "idle" })).toMatchObject({ rank: "needs-you", reason: "failed-turn", order: 0 });
    expect(attentionOf({ turnState: "failed" })).toMatchObject({ rank: "needs-you", reason: "failed-turn", order: 0 });
    expect(attentionOf({ status: "errored: exit 1" })).toMatchObject({ rank: "needs-you", reason: "failed-turn", order: 0 });
    expect(attentionOf({ status: "failed: timeout" })).toMatchObject({ rank: "needs-you", reason: "failed-turn", order: 0 });
  });

  it("classifies finished turns with unseen output as done, and demotes them to idle once seen", () => {
    expect(attentionOf({ status: "done", ts: 1000 })).toMatchObject({ rank: "done", reason: "unseen-done", order: 1 });
    expect(attentionOf({ status: "finished", ts: 1000 })).toMatchObject({ rank: "done", reason: "unseen-done", order: 1 });
    expect(attentionOf({ turnState: "done", ts: 1000 })).toMatchObject({ rank: "done", reason: "unseen-done", order: 1 });
    expect(attentionOf({ status: "idle", cardStatus: "testing", ts: 1000 })).toMatchObject({ rank: "done", reason: "unseen-done", order: 1 });
    expect(attentionOf({ status: "idle", cardStatus: "done", ts: 1000 })).toMatchObject({ rank: "done", reason: "unseen-done", order: 1 });
    expect(attentionOf({ status: "idle", unseenOutput: true, ts: 1000 })).toMatchObject({ rank: "done", reason: "unseen-done", order: 1 });

    expect(attentionOf({ status: "done", ts: 1000, seenAt: 1000 })).toMatchObject({ rank: "idle", reason: "idle", order: 3 });
    expect(attentionOf({ status: "done", ts: 1000, seenAt: 1500 })).toMatchObject({ rank: "idle", reason: "idle", order: 3 });
    expect(attentionOf({ status: "done", ts: 2000, seenAt: 1500 })).toMatchObject({ rank: "done", reason: "unseen-done", order: 1 });
    expect(attentionOf({ status: "done", unseenOutput: false })).toMatchObject({ rank: "idle", reason: "idle", order: 3 });

    // Seeing a seat never clears a live needs-you condition.
    expect(attentionOf({ pendingAsk: true, ts: 1000, seenAt: 2000 })).toMatchObject({ rank: "needs-you", reason: "pending-ask" });
  });

  it("classifies active work as working and overrides finished cards when a new turn starts", () => {
    expect(attentionOf({ status: "working · card 12" })).toMatchObject({ rank: "working", reason: "working", order: 2 });
    expect(attentionOf({ status: "working · card 13", cardStatus: "testing" })).toMatchObject({ rank: "working", reason: "working", order: 2 });
    expect(attentionOf({ turnState: "running" })).toMatchObject({ rank: "working", reason: "working", order: 2 });
    expect(attentionOf({ lastSeen: NOW - 10_000, now: NOW })).toMatchObject({ rank: "working", reason: "working", order: 2 });
    // Explicit idle status is not overridden by a recent heartbeat.
    expect(attentionOf({ status: "idle", lastSeen: NOW - 5_000, now: NOW })).toMatchObject({ rank: "idle", reason: "idle", order: 3 });
    // Freshly moved testing card wins over heartbeat-only busy inference when no working status is reported.
    expect(attentionOf({ lastSeen: NOW - 5_000, cardStatus: "testing", now: NOW })).toMatchObject({ rank: "done", reason: "unseen-done", order: 1 });
  });

  it("classifies idle, benched and offline seats as idle unless waiting on a decision or failed", () => {
    expect(attentionOf({ status: "idle" })).toMatchObject({ rank: "idle", reason: "idle", order: 3 });
    expect(attentionOf({ status: "parked (exhausted)" })).toMatchObject({ rank: "idle", reason: "idle", order: 3 });
    expect(attentionOf({ lastSeen: NOW - 120_000, now: NOW })).toMatchObject({ rank: "idle", reason: "idle", order: 3 });
    expect(attentionOf({ online: false, status: "working · stale" })).toMatchObject({ rank: "idle", reason: "idle", order: 3 });
    expect(attentionOf({ online: false, pendingHold: true })).toMatchObject({ rank: "needs-you", reason: "pending-hold" });
    expect(attentionOf({ online: false, cardStatus: "blocked" })).toMatchObject({ rank: "needs-you", reason: "card-blocked" });
  });
});

describe("compareAttention and sortByAttention", () => {
  it("orders needs-you > done > working > idle, most recent first, and stays stable on ties", () => {
    expect(ATTENTION_ORDER).toEqual({ "needs-you": 0, done: 1, working: 2, idle: 3 });
    const rows = [
      { id: "idle-old", att: { rank: "idle" as const, ts: 10 } },
      { id: "working-1", att: { rank: "working" as const, ts: 50 } },
      { id: "done-old", att: { rank: "done" as const, ts: 20 } },
      { id: "needs-tie-a", att: { rank: "needs-you" as const, ts: 100 } },
      { id: "idle-new", att: { rank: "idle" as const, ts: 90 } },
      { id: "needs-tie-b", att: { rank: "needs-you" as const, ts: 100 } },
      { id: "done-new", att: { rank: "done" as const, ts: 80 } },
      { id: "needs-newest", att: { rank: "needs-you" as const, ts: 200 } },
    ];
    expect(sortByAttention(rows, r => r.att).map(r => r.id)).toEqual([
      "needs-newest",
      "needs-tie-a",
      "needs-tie-b",
      "done-new",
      "done-old",
      "working-1",
      "idle-new",
      "idle-old",
    ]);
    expect(compareAttention({ rank: "done", ts: 10 }, { rank: "working", ts: 999 })).toBeLessThan(0);
    expect(compareAttention({ rank: "idle", ts: 50 }, { rank: "idle", ts: 50 })).toBe(0);
  });
});

describe("latestCardForSeat and isPendingAskMessage", () => {
  it("picks the most recently updated relevant card and ignores ancient done cards", () => {
    const cards: Card[] = [
      { id: 1, project: "trantor", title: "Old done", status: "done", assignee: "codex-8:trantor", updated: NOW - 48 * 3600_000 },
      { id: 2, project: "trantor", title: "Recent done", status: "done", assignee: "glm-5:trantor", updated: NOW - 10 * 60_000 },
      { id: 3, project: "trantor", title: "Testing", status: "testing", workedBy: "kimi-9:trantor", updated: NOW - 5 * 60_000 },
      { id: 4, project: "trantor", title: "Todo", status: "todo", assignee: "codex-8:trantor", updated: NOW },
    ];
    expect(latestCardForSeat(cards, "codex-8:trantor", { now: NOW })).toBeUndefined();
    expect(latestCardForSeat(cards, "glm-5:trantor", { now: NOW })?.id).toBe(2);
    expect(latestCardForSeat(cards, "kimi-9:trantor", { now: NOW })?.id).toBe(3);
  });

  it("distinguishes blocking asks from deliveries, status notices and stale or answered messages", () => {
    const ask: Message = { id: 9001, ts: Date.now(), from: "codex-8:trantor", to: "owner", project: "trantor", kind: "ask", text: "Need staging token" };
    const question: Message = { id: 9002, ts: Date.now(), from: "glm-5:trantor", to: "owner", project: "trantor", kind: "ask", text: "Ship behind a flag?" };
    const delivery: Message = { id: 9003, ts: Date.now(), from: "kimi-9:trantor", to: "owner", project: "trantor", kind: "delivery", text: "Finished #42?" };
    const dryRun: Message = { id: 9004, ts: Date.now(), from: "duty:trantor", to: "owner", project: "trantor", kind: "alert", text: "No action needed?" };
    const all = [ask, question, delivery, dryRun];
    expect(isPendingAskMessage(ask, all, [])).toBe(true);
    expect(isPendingAskMessage(question, all, [])).toBe(true);
    expect(isPendingAskMessage(delivery, all, [])).toBe(false);
    expect(isPendingAskMessage(dryRun, all, [])).toBe(false);

    markAnswered(9002);
    expect(isPendingAskMessage(question, all, [])).toBe(false);
  });

  it("treats a question as pending by the Inbox's own rule, question mark or not (#16267)", () => {
    const plain: Message = { id: 9005, ts: Date.now(), from: "trantor-duty:trantor", to: "owner", project: "trantor", kind: "ask", text: "Please choose the next step" };
    const statusQuestion: Message = { id: 9006, ts: Date.now(), from: "codex-8:trantor", to: "owner", project: "trantor", kind: "status", text: "Rebased onto main. Ship it?" };
    const settled: Message = { inboxQuestion: { state: "resolved", reason: "Withdrawn" }, id: 9007, ts: Date.now(), from: "kimi-9:trantor", to: "owner", project: "trantor", kind: "ask", text: "Use the old token" };
    const again: Message = { id: 9008, ts: Date.now(), from: "kimi-9:trantor", to: "owner", project: "trantor", kind: "ask", text: "Never mind, use the new token" };
    const all = [plain, statusQuestion, settled, again];
    expect(isPendingAskMessage(plain, all, [])).toBe(true);
    expect(isPendingAskMessage(statusQuestion, all, [])).toBe(false);
    expect(isPendingAskMessage(settled, all, [])).toBe(false);
    expect(isPendingAskMessage(again, all, [])).toBe(true);
    // The Inbox's Needs you selection names exactly the same messages.
    const inbox = needsYouItems(makeInboxItems({ messages: all, proposals: [], holds: [], peers: [], cards: [] }));
    expect(inbox.map(item => item.key)).toEqual(all.filter(m => isPendingAskMessage(m, all, [])).map(m => `message-${m.id}`));
  });
});

describe("rankFleetSeats and waitingSeats", () => {
  it("ranks seats across projects, deduplicates signals, and includes blocked orchestrators", () => {
    const peers: Peer[] = [
      { session: "kimi-9:proj-a", project: "proj-a", online: true, lastSeen: NOW - 1_000, status: "idle", kind: "agent" },
      { session: "glm-5:proj-a", project: "proj-a", online: true, lastSeen: NOW - 2_000, status: "done", kind: "agent" },
      { session: "codex-8:proj-b", project: "proj-b", online: true, lastSeen: NOW - 5_000, status: "working · card 7", kind: "agent" },
      { session: "deepseek-2:proj-a", project: "proj-a", online: true, lastSeen: NOW - 3_000, status: "working · card 8", kind: "agent" },
      { session: "genesis:proj-a", project: "proj-a", online: true, lastSeen: NOW, kind: "tool" },
    ];
    const holds: FileHold[] = [
      { id: 1, project: "proj-b", file: "src/app.ts", session: "codex-8:proj-b", other: "glm-5:proj-b", status: "pending", ts: NOW - 4_000 },
    ];
    const proposals: Proposal[] = [
      { id: 2, project: "proj-b", session: "codex-8:proj-b", scope: "push", condition: "green", exclusions: "force", status: "pending", ts: NOW - 1_500 },
    ];
    const ranked = rankFleetSeats({
      peers,
      holds,
      proposals,
      orchestratorStates: { "proj-c": "blocked" },
      ownMachine: "workstation",
      now: NOW,
    });
    expect(ranked.map(s => `${s.project}/${s.label}:${s.attention.rank}`)).toEqual([
      "proj-b/codex-8:needs-you",
      "proj-c/orchestrator:needs-you",
      "proj-a/glm-5:done",
      "proj-a/deepseek-2:working",
      "proj-a/kimi-9:idle",
    ]);

    const waiting = waitingSeats({ peers, holds, proposals, orchestratorStates: { "proj-c": "blocked" }, ownMachine: "workstation", now: NOW });
    expect(waiting).toHaveLength(2);
    expect(waiting[0]).toMatchObject({ project: "proj-b", seatKey: "codex-8:proj-b", label: "codex-8" });
    expect(waiting[1]).toMatchObject({ project: "proj-c", seatKey: "__orchestrator__", label: "orchestrator", isOrchestrator: true });
  });

  it("respects seen deliveries and seen seats", () => {
    const msg: Message = { id: 9100, ts: NOW - 2_000, from: "glm-5:proj-a", to: "owner", project: "proj-a", kind: "delivery", text: "Card done" };
    const peers: Peer[] = [{ session: "glm-5:proj-a", project: "proj-a", online: true, lastSeen: NOW - 2_000, status: "idle", kind: "agent" }];
    expect(rankFleetSeats({ peers, messages: [msg], now: NOW })[0]?.attention.rank).toBe("done");
    markSeen(9100);
    expect(rankFleetSeats({ peers, messages: [msg], now: NOW })[0]?.attention.rank).toBe("idle");
  });

  it("ranks a seat with an Inbox needs-you item first, even when its status says idle (#16267)", () => {
    const peers: Peer[] = [
      { session: "kimi-3:proj-a", project: "proj-a", online: true, lastSeen: NOW - 4 * 60_000, status: "idle", kind: "agent" },
      { session: "glm-7:proj-a", project: "proj-a", online: true, lastSeen: NOW - 2 * 60_000, status: "working · card 16259", kind: "agent" },
      { session: "trantor-duty:proj-b", project: "proj-b", online: true, lastSeen: NOW - 60_000, status: "idle", kind: "agent" },
    ];
    const question: Message = { id: 162661, ts: NOW - 13 * 3600_000, from: "trantor-duty:proj-b", to: "owner", project: "proj-b", kind: "ask", text: "Please choose the next step" };
    const plainOrder = ["glm-7", "trantor-duty", "kimi-3"];

    const ranked = rankFleetSeats({ peers, messages: [question], now: NOW });
    expect(ranked.map(s => `${s.label}:${s.attention.rank}`)).toEqual(["trantor-duty:needs-you", "glm-7:working", "kimi-3:idle"]);
    // ts stays the seat's newest signal (its heartbeat); the question's own age is on the item.
    expect(ranked[0]).toMatchObject({
      attention: { reason: "pending-ask", ts: NOW - 60_000 },
      needsYouItem: { key: "message-162661", ts: NOW - 13 * 3600_000, message: { text: "Please choose the next step" } },
    });
    expect(waitingSeats({ peers, messages: [question], now: NOW }).map(s => s.session)).toEqual(["trantor-duty:proj-b"]);
    // A seat known only from its question is still a seat.
    expect(rankFleetSeats({ peers: [], messages: [question], now: NOW })[0]).toMatchObject({ session: "trantor-duty:proj-b", project: "proj-b", online: true });

    // No open Inbox item, or one the operator already answered: the attention order is unchanged.
    expect(rankFleetSeats({ peers, now: NOW }).map(s => s.label)).toEqual(plainOrder);
    markAnswered(162661);
    const answered = rankFleetSeats({ peers, messages: [question], now: NOW });
    expect(answered.map(s => s.label)).toEqual(plainOrder);
    expect(answered.every(s => s.attention.rank !== "needs-you" && s.needsYouItem === undefined)).toBe(true);
  });

  it("keeps holds and proposals on the Inbox's needs-you selection and exposes the item behind the rank", () => {
    const holds: FileHold[] = [
      { id: 1, project: "proj-b", file: "src/app.ts", session: "codex-8:proj-b", other: "glm-5:proj-b", status: "pending", ts: NOW - 4_000 },
      { id: 2, project: "proj-b", file: "src/old.ts", session: "kimi-9:proj-b", other: "glm-5:proj-b", status: "pending", ts: NOW - 9_000 },
    ];
    const proposals: Proposal[] = [
      { id: 3, project: "proj-b", session: "kimi-9:proj-b", scope: "push", condition: "green", exclusions: "force", status: "pending", ts: NOW - 1_500 },
    ];
    const ranked = rankFleetSeats({ peers: [], holds, proposals, now: NOW });
    // Both rank needs-you, most recent signal first: kimi-9's proposal is newer than codex-8's hold.
    expect(ranked.map(s => `${s.session}:${s.attention.reason}`)).toEqual(["kimi-9:proj-b:pending-hold", "codex-8:proj-b:pending-hold"]);
    // A seat with both a held edit and a proposal reports the held edit, the reason it ranks by.
    expect(ranked[0]?.needsYouItem).toMatchObject({ kind: "collision", hold: { id: 2 } });
    expect(ranked[0]?.attention.ts).toBe(NOW - 1_500);
    expect(ranked[1]?.needsYouItem).toMatchObject({ kind: "collision", hold: { id: 1 } });
  });

  it("keeps bare-agent cards scoped to their project and uses orchestratorLastSeen timestamps", () => {
    const peers: Peer[] = [
      { session: "codex-8:proj-a", project: "proj-a", online: true, lastSeen: NOW - 5_000, status: "working", machine: "host-a", kind: "agent" },
    ];
    const cards: Card[] = [
      { id: 101, project: "proj-b", title: "Other project card", status: "blocked", assignee: "codex-8", updated: NOW - 1_000 },
      { id: 102, project: "proj-a", title: "Matching project card", status: "doing", assignee: "codex-8", updated: NOW - 2_000 },
    ];
    const ranked = rankFleetSeats({
      peers,
      cards,
      orchestratorStates: { "proj-c": "idle" },
      orchestratorLastSeen: { "proj-c": NOW - 3_000 },
      ownMachine: "host-a",
      now: NOW,
    });
    expect(ranked[0]).toMatchObject({ session: "codex-8:proj-a", machine: "host-a" });
    expect(ranked[0]?.card?.id).toBe(102);
    expect(ranked[0]?.attention.rank).toBe("working");
    expect(ranked[1]).toMatchObject({ project: "proj-c", isOrchestrator: true, machine: "host-a" });
    expect(ranked[1]?.attention.ts).toBe(NOW - 3_000);
  });
});

describe("seat seen tracking", () => {
  let mem: Map<string, string>;
  beforeEach(() => {
    mem = new Map();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: string) => { mem.set(k, v); },
      removeItem: (k: string) => { mem.delete(k); },
      clear: () => mem.clear(),
      key: () => null,
      length: 0,
    });
    resetSeenSeats();
  });
  afterEach(() => {
    resetSeenSeats();
    vi.unstubAllGlobals();
  });

  it("persists seen timestamps monotonically and notifies listeners", () => {
    const listener = vi.fn();
    const off = onAttentionSeenChange(listener);
    expect(seatSeenAt("glm-5:trantor")).toBeNull();
    markSeatSeen("glm-5:trantor", 1000);
    expect(seatSeenAt("glm-5:trantor")).toBe(1000);
    expect(listener).toHaveBeenCalledTimes(1);
    markSeatSeen("glm-5:trantor", 900);
    expect(seatSeenAt("glm-5:trantor")).toBe(1000);
    expect(listener).toHaveBeenCalledTimes(1);
    markSeatSeen("glm-5:trantor", 2000);
    expect(seatSeenAt("glm-5:trantor")).toBe(2000);
    expect(listener).toHaveBeenCalledTimes(2);
    off();
  });
});
