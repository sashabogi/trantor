import { describe, expect, it } from "vitest";
import { stalenessOf } from "./staleness";
import type { Card, Message, Peer } from "../../shared/api/client";

const msg = (over: Partial<Message> = {}): Message =>
  ({ id: 1, ts: Date.now(), from: "seat:trantor", to: "owner", project: "trantor", kind: "ask", text: "?", ...over });

const card = (id: number, status: string): Card =>
  ({ id, project: "trantor", title: `card ${id}`, status });

describe("stalenessOf", () => {
  it("a newer message from the same sender supersedes the older one", () => {
    const older = msg({ id: 10 });
    const newer = msg({ id: 11 });
    expect(stalenessOf(older, [older, newer], [], []))
      .toEqual({ stale: true, reason: "seat:trantor asked again since" });
  });

  it("…but the newer message itself is not superseded", () => {
    const older = msg({ id: 10 });
    const newer = msg({ id: 11 });
    expect(stalenessOf(newer, [older, newer], [], []).stale).toBe(false);
  });

  it("a newer message from a DIFFERENT sender supersedes nothing", () => {
    const m = msg({ id: 10 });
    const other = msg({ id: 11, from: "other:trantor" });
    expect(stalenessOf(m, [m, other], [], []).stale).toBe(false);
  });

  it("the work is over when EVERY cited card is closed", () => {
    const m = msg({ refs: [100, 101] });
    const cards = [card(100, "done"), card(101, "failed")];
    expect(stalenessOf(m, [m], [], cards))
      .toEqual({ stale: true, reason: "#100, #101 are done" });
  });

  it("stale and cancelled count as closed too, not just done and failed", () => {
    expect(stalenessOf(msg({ refs: [100] }), [], [], [card(100, "stale")]).stale).toBe(true);
    expect(stalenessOf(msg({ refs: [100] }), [], [], [card(100, "cancelled")]).stale).toBe(true);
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

  it("a question without an answerable subject becomes stale at 24 hours", () => {
    const now = Date.now();
    const m = msg({ ts: now - 24 * 60 * 60 * 1000 });
    expect(stalenessOf(m, [m], [], [], now - 1).stale).toBe(false);
    expect(stalenessOf(m, [m], [], [], now))
      .toEqual({ stale: true, reason: "No answerable subject after 24 hours" });
  });

  it("sender liveness is not a signal — an offline sender's question still matters", () => {
    const peers: Peer[] = [{ session: "seat:trantor", online: false, lastSeen: 0 }];
    const m = msg({ from: "seat:trantor" });
    expect(stalenessOf(m, [m], peers, []).stale).toBe(false);
  });
});
