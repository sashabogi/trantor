// #14365: what the hub status of a seat that cannot work becomes in the seat view.
import { describe, expect, it } from "vitest";
import { benchedWords, seatViews, showsPlaces } from "./seatModel";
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
    expect(seatViews([on("MacBook-Pro-M1")], [], [], [], "MacBook-Pro-M1")[0].machine).toBeUndefined();
  });
  it("keeps another machine's label, and keeps any label while this Mac's id is unread", () => {
    expect(seatViews([on("netcup")], [], [], [], "MacBook-Pro-M1")[0].machine).toBe("netcup");
    expect(seatViews([on("MacBook-Pro-M1")], [])[0].machine).toBe("MacBook-Pro-M1");
  });
});

describe("where each seat runs (#13917)", () => {
  const on = (key: string, machine?: string, orch = false): PaneTarget =>
    ({ ...target("idle"), key, label: key, agent: key, session: orch ? "MacBook-Pro-M1:trantor" : `${key}:trantor`, machine, isOrchestrator: orch });
  it("reads this Mac's own label and a labelless host session as 'this Mac', another machine by its label", () => {
    expect(placeOf("MacBook-Pro-M1", "claude-4:trantor", "MacBook-Pro-M1")).toBe(THIS_MAC);
    expect(placeOf(undefined, "MacBook-Pro-M1:trantor", "MacBook-Pro-M1")).toBe(THIS_MAC);
    expect(placeOf("netcup", "glm-5:trantor", "MacBook-Pro-M1")).toBe("netcup");
    expect(placeOf(undefined, "kimi-9:trantor", "MacBook-Pro-M1")).toBeUndefined();
  });
  it("gives the orchestrator and a local seat 'this Mac' and a netcup seat 'netcup', and badges only a mixed crew", () => {
    const seats = seatViews([on("orchestrator", undefined, true), on("claude-4", "MacBook-Pro-M1"), on("glm-5", "netcup")], [], [], [], "MacBook-Pro-M1");
    expect(seats.map(s => s.place)).toEqual([THIS_MAC, THIS_MAC, "netcup"]);
    expect(showsPlaces(seats)).toBe(true);
    expect(showsPlaces(seats.slice(0, 2))).toBe(false);
  });
});
