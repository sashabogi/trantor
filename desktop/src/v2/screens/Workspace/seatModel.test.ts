// #14365: what the hub status of a seat that cannot work becomes in the seat view.
import { describe, expect, it } from "vitest";
import { agentStatusLine, benchedWords, duration, elapsed, isCollapsedAgent, matchSeatKey, orderSeatTabs, seatViews, showsPlaces, type SubagentInfo } from "./seatModel";
import { placeOf, THIS_MAC } from "../../ui/identity";
import type { PaneTarget } from "../../../features/workspace/paneTargets";

const target = (status: string): PaneTarget => ({ key: "codex-8:trantor", label: "codex-8", agent: "codex-8", brand: "codex", session: "codex-8:trantor", online: true, status, isOrchestrator: false });

describe("benched seats in the seat view", () => {
  it("keeps a parked runner's own words instead of 'ready'", () => {
    expect(benchedWords("parked (exhausted)")).toBe("parked (exhausted)");
    expect(benchedWords("stalled · no activity")).toBe("stalled · no activity");
    expect(benchedWords("idle")).toBeNull();
    const [seat] = seatViews([target("parked (exhausted)")], []);
    expect(seat.presence).toBe("ready");
    expect(seat.words).toBe("parked (exhausted)");
    expect(seatViews([target("idle")], [])[0].words).toBe("ready");
  });
});

describe("a seat on this Mac is local (#14047 drill)", () => {
  const on = (machine: string): PaneTarget => ({ ...target("idle"), machine });
  it("drops this Mac's own label, so the Workspace scopes the sidebar to the seat's worktree", () => {
    expect(seatViews([on("MacBook-Example")], [], [], [], "MacBook-Example")[0].machine).toBeUndefined();
  });
  it("keeps another machine's label, and keeps any label while this Mac's id is unread", () => {
    expect(seatViews([on("remotehost")], [], [], [], "MacBook-Example")[0].machine).toBe("remotehost");
    expect(seatViews([on("MacBook-Example")], [])[0].machine).toBe("MacBook-Example");
  });
});

describe("where each seat runs (#13917)", () => {
  const on = (key: string, machine?: string, orch = false): PaneTarget =>
    ({ ...target("idle"), key, label: key, agent: key, session: orch ? "MacBook-Example:trantor" : `${key}:trantor`, machine, isOrchestrator: orch });
  it("reads this Mac's own label and a labelless host session as 'this Mac', another machine by its label", () => {
    expect(placeOf("MacBook-Example", "claude-4:trantor", "MacBook-Example")).toBe(THIS_MAC);
    expect(placeOf(undefined, "MacBook-Example:trantor", "MacBook-Example")).toBe(THIS_MAC);
    expect(placeOf("remotehost", "glm-5:trantor", "MacBook-Example")).toBe("remotehost");
    expect(placeOf(undefined, "kimi-9:trantor", "MacBook-Example")).toBeUndefined();
  });
  it("gives the orchestrator and a local seat 'this Mac' and a remotehost seat 'remotehost', and badges only a mixed crew", () => {
    const seats = seatViews([on("orchestrator", undefined, true), on("claude-4", "MacBook-Example"), on("glm-5", "remotehost")], [], [], [], "MacBook-Example");
    expect(seats.map(s => s.place)).toEqual([THIS_MAC, THIS_MAC, "remotehost"]);
    expect(showsPlaces(seats)).toBe(true);
    expect(showsPlaces(seats.slice(0, 2))).toBe(false);
  });
});

// #14265: a sub-agent tab says its status with its elapsed time, and a failed agent folds like a finished one.
describe("sub-agent status lines", () => {
  const info = (state: SubagentInfo["state"], startedMs: number | null, lastActivityMs: number): SubagentInfo =>
    ({ id: "a1", description: "Review", subagentType: null, startedMs, lastActivityMs, rows: 3, state });

  it("reads running, finished and failed with how long", () => {
    expect(duration(45_000)).toBe("45s");
    expect(duration(12 * 60_000)).toBe("12m");
    expect(duration(65 * 60_000)).toBe("1h 5m");
    expect(agentStatusLine(info("running", 0, 0), 180_000)).toBe("running 3m");
    expect(agentStatusLine(info("done", 0, 240_000), 999_999)).toBe("finished in 4m");
    expect(agentStatusLine(info("failed", 0, 120_000), 999_999)).toBe("failed after 2m");
    expect(agentStatusLine(info("failed", null, 120_000), 999_999)).toBe("failed");
  });

  it("counts a tab's live elapsed time to the second (#14265)", () => {
    expect(elapsed(40_400)).toBe("40s");
    expect(elapsed(72_000)).toBe("1m 12s");
    expect(elapsed(63 * 60_000 + 5_000)).toBe("1h 3m");
    expect(elapsed(-5)).toBe("0s");
  });

  it("names a failed agent failed and folds it after ten quiet minutes", () => {
    const [seat] = seatViews([], [], [], [info("failed", 0, 0)]);
    expect(seat.words).toBe("failed");
    expect(isCollapsedAgent(seat, 11 * 60_000)).toBe(true);
    expect(isCollapsedAgent(seat, 11 * 60_000, seat.key)).toBe(false);
  });
});

describe("orderSeatTabs and matchSeatKey (#16258)", () => {
  const mk = (key: string, status: string, lastSeen: number, isOrchestrator = false): PaneTarget => ({
    key: isOrchestrator ? "__orchestrator__" : `${key}:trantor`,
    label: isOrchestrator ? "orchestrator" : key,
    agent: key,
    brand: key,
    session: isOrchestrator ? "MacBook-Example:trantor" : `${key}:trantor`,
    online: true,
    status,
    lastSeen,
    isOrchestrator,
  });

  it("pins orchestrator first, then sorts crew seats needs-you > done > working > idle, most recent first", () => {
    const seats = seatViews([
      mk("kimi-9", "idle", 500),
      mk("deepseek-2", "working · card 1", 400),
      mk("glm-5", "done", 300),
      mk("orch", "idle", 100, true),
      mk("codex-8", "blocked: asking", 200),
    ], []);
    expect(orderSeatTabs(seats).map(s => s.label)).toEqual([
      "orchestrator", "codex-8", "glm-5", "deepseek-2", "kimi-9",
    ]);
  });

  it("resolves seat keys by tab key, session id, agent name, or orchestrator alias", () => {
    const seats = seatViews([mk("orch", "idle", 100, true), mk("codex-8", "idle", 200)], []);
    expect(matchSeatKey(seats, "codex-8:trantor")).toBe("codex-8:trantor");
    expect(matchSeatKey(seats, "codex-8")).toBe("codex-8:trantor");
    expect(matchSeatKey(seats, "__orchestrator__")).toBe("__orchestrator__");
    expect(matchSeatKey(seats, "MacBook-Example:trantor")).toBe("__orchestrator__");
    expect(matchSeatKey(seats, "missing")).toBeNull();
  });
});
