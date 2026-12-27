import { describe, expect, it } from "vitest";
import { foundMessageIndex, parseHistorySearch, type HistoryHit, harnessLabel, parseSessionsListing, sessionAge, sessionMatches, storeLabel, type SessionRow } from "./sessionsApi";

const row: SessionRow = {
  id: "s1",
  harness: "codex",
  title: "Build the Sessions mode",
  lastMessage: "The transcript decoder is green",
  messageCount: 12,
  model: "gpt-5.5",
  branch: "seat/codex",
  updatedAt: 1_000_000,
  cwd: "/Users/test/.agent-bus/worktrees/trantor/codex",
};

describe("session history presentation", () => {
  it("formats relative ages at the list's minute and hour boundaries", () => {
    expect(sessionAge(1_000_000, 1_020_000)).toBe("just now");
    expect(sessionAge(1_000_000, 1_120_000)).toBe("2m ago");
    expect(sessionAge(1_000_000, 8_200_000)).toBe("2h ago");
  });

  it("searches title, transcript preview, harness, model, branch, and cwd", () => {
    for (const query of ["sessions", "decoder", "codex", "gpt-5.5", "seat/codex", "worktrees"]) {
      expect(sessionMatches(row, query), query).toBe(true);
    }
    expect(sessionMatches(row, "claude-fable")).toBe(false);
  });

  it("reads the listing with per-store warnings, and the older bare array (#13987 drill)", () => {
    const listing = parseSessionsListing(JSON.stringify({ sessions: [row], warnings: [{ store: "opencode", message: "file is not a database" }] }));
    expect(listing.sessions.map(s => s.id)).toEqual(["s1"]);
    expect(listing.warnings).toEqual([{ store: "opencode", message: "file is not a database" }]);
    expect(parseSessionsListing("[]")).toEqual({ sessions: [], warnings: [] });
    expect(storeLabel("opencode")).toBe("OpenCode");
    expect(storeLabel("files")).toBe("files");
  });

  it("uses explicit harness names", () => {
    expect(harnessLabel("claude")).toBe("Claude");
    expect(harnessLabel("opencode")).toBe("OpenCode");
    expect(harnessLabel("kimi")).toBe("Kimi");
  });
});

describe("conversation search parsing", () => {
  const hit = { chat: "codex:one", turn: 2, role: "agent", at: "2026-12-01T12:00:00Z", text: "found words", title: "A chat" };
  const result = { hits: [hit], total: 1, chats: 1, indexing: false, done: 2, of: 2 };

  it("preserves typed hits and index progress", () => {
    expect(parseHistorySearch(JSON.stringify(result))).toEqual(result);
    expect(parseHistorySearch(JSON.stringify({ ...result, hits: [], indexing: true }))).toMatchObject({ indexing: true, hits: [] });
  });

  it("refuses a malformed row rather than trusting a partial result", () => {
    for (const bad of [null, {}, { ...hit, chat: "unqualified" }, { ...hit, chat: "unknown:x" },
      { ...hit, turn: 0 }, { ...hit, turn: 1.5 }, { ...hit, role: "user" }, { ...hit, at: "" },
      { ...hit, text: 1 }, { ...hit, title: null }]) {
      expect(() => parseHistorySearch(JSON.stringify({ ...result, hits: [hit, bad] }))).toThrow();
    }
    for (const bad of [null, [], {}, { ...result, hits: {} }, { ...result, total: "1" },
      { ...result, chats: -1 }, { ...result, done: 0.5 }, { ...result, of: null },
      { ...result, indexing: "false" }, { enabled: false, message: "History is off" }]) {
      expect(() => parseHistorySearch(JSON.stringify(bad))).toThrow();
    }
  });

  it("only maps a found turn when the transcript's text and role agree", () => {
    const messages = [{ role: "user" as const, text: "question" }, { role: "assistant" as const, text: "We found words here" }];
    const found: HistoryHit = { ...hit, role: "agent", text: "…found words…" };
    expect(foundMessageIndex(messages, found)).toBe(1);
    expect(foundMessageIndex(messages, { ...found, turn: 1 })).toBe(-1);
    expect(foundMessageIndex(messages, { ...found, role: "person" })).toBe(-1);
    expect(foundMessageIndex(messages, { ...found, text: "something else" })).toBe(-1);
    expect(foundMessageIndex(messages, { ...found, role: "note" })).toBe(-1);
  });
});
