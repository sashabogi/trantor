import { describe, expect, it } from "vitest";
import { stalenessOf } from "./staleness";
import type { Card, Message, Peer } from "../../shared/api/client";

const msg = (over: Partial<Message> = {}): Message =>
  ({ id: 1, ts: Date.now(), from: "seat:trantor", to: "owner", project: "trantor", kind: "ask", text: "?", ...over });

const card = (id: number, status: string): Card =>
  ({ id, project: "trantor", title: `card ${id}`, status });

describe("stalenessOf", () => {
  it("a newer question from the same sender leaves the older one waiting", () => {
    const older = msg({ id: 10 });
    const newer = msg({ id: 11 });
    expect(stalenessOf(older, [older, newer], [], []).stale).toBe(false);
    expect(stalenessOf(newer, [older, newer], [], []).stale).toBe(false);
  });

  it("the hub's stored decision ends a question, with its reason", () => {
    const m = msg({ inboxQuestion: { state: "resolved", reason: "Declined" } });
    expect(stalenessOf(m, [m], [], [])).toEqual({ stale: true, reason: "Declined" });
  });

  it("a reply ends it before the mailbox refresh brings the decision", () => {
    const m = msg({ id: 10, inboxQuestion: { state: "open" } });
    expect(stalenessOf(m, [m, msg({ id: 11, from: "owner", to: m.from, re: 10, kind: "delivery" })], [], []).stale).toBe(true);
  });

  it("a newer message from a DIFFERENT sender supersedes nothing", () => {
    const m = msg({ id: 10 });
    const other = msg({ id: 11, from: "other:trantor" });
    expect(stalenessOf(m, [m, other], [], []).stale).toBe(false);
  });

  it("closed cards do not answer a question about them", () => {
    const m = msg({ refs: [100, 101] });
    for (const status of ["done", "failed", "stale", "cancelled"]) {
      expect(stalenessOf(m, [m], [], [card(100, status), card(101, status)]).stale).toBe(false);
    }
  });

  it("a single OPEN cited card keeps the thread live", () => {
    const m = msg({ refs: [100, 101] });
    const cards = [card(100, "done"), card(101, "doing")];
    expect(stalenessOf(m, [m], [], cards).stale).toBe(false);
  });

  it("a cited card the hub no longer serves keeps the thread live (missing ≠ closed)", () => {
    const m = msg({ refs: [100, 999] });
    expect(stalenessOf(m, [m], [], [card(100, "done")]).stale).toBe(false);
  });

  it("age alone is not a signal while the question has an open card subject", () => {
    const m = msg({ ts: Date.now() - 30 * 24 * 60 * 60 * 1000, refs: [100] });
    expect(stalenessOf(m, [m], [], [card(100, "doing")]).stale).toBe(false);
  });

  it("age alone does not end a question without a card either; the hub says when one expired", () => {
    const m = msg({ ts: Date.now() - 25 * 60 * 60 * 1000 });
    expect(stalenessOf(m, [m], [], []).stale).toBe(false);
    expect(stalenessOf({ ...m, inboxQuestion: { state: "stale", reason: "Expired" } }, [m], [], []))
      .toEqual({ stale: true, reason: "Expired" });
  });

  it("sender liveness is not a signal — an offline sender's question still matters", () => {
    const peers: Peer[] = [{ session: "seat:trantor", online: false, lastSeen: 0 }];
    const m = msg({ from: "seat:trantor" });
    expect(stalenessOf(m, [m], peers, []).stale).toBe(false);
  });
});
