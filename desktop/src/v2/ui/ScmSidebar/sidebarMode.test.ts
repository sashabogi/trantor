import { describe, expect, it } from "vitest";
import { landOffered, pendingFirst, sidebarLayout } from "./sidebarMode";

describe("sidebarLayout (#14730)", () => {
  it("all modes stage on the checkout and Mixed leads the groups with review", () => {
    expect(sidebarLayout("orchestrator")).toEqual({ staging: true, manualGit: false, reviewFirst: false });
    expect(sidebarLayout("mixed")).toEqual({ staging: true, manualGit: false, reviewFirst: true });
    expect(sidebarLayout("developer")).toEqual({ staging: true, manualGit: true, reviewFirst: false });
  });
  it.each(["orchestrator", "mixed", "developer"] as const)("keeps agent worktrees read only in %s", mode => {
    expect(sidebarLayout(mode, "wt:/repo/agent").staging).toBe(false);
    expect(sidebarLayout(mode, "codex-8").staging).toBe(mode === "developer");
  });
});

describe("pendingFirst (#14730)", () => {
  it("keeps seats with pending hunks, most first, ties in seat order", () => {
    expect(pendingFirst(["a", "b", "c", "d"], { a: 1, b: 0, c: 3, d: 1 })).toEqual([
      { seat: "c", pending: 3 }, { seat: "a", pending: 1 }, { seat: "d", pending: 1 },
    ]);
  });

  it("is empty when nothing is pending or a seat was never read", () => {
    expect(pendingFirst(["a", "b"], {})).toEqual([]);
  });
});

describe("landOffered (#14728)", () => {
  const rule = (source: "hub" | "defaults", land: "auto" | "review" | "click") => ({ source, effective: { land, push: "click" as const, integrate: "auto" as const } });
  it("Developer always lands by click; another mode only when the hub confirms a click-only land rule", () => {
    expect(landOffered(sidebarLayout("developer"), rule("hub", "auto"))).toBe(true);
    expect(landOffered(sidebarLayout("orchestrator"), rule("hub", "auto"))).toBe(false);
    expect(landOffered(sidebarLayout("mixed"), rule("hub", "review"))).toBe(false);
    expect(landOffered(sidebarLayout("orchestrator"), rule("hub", "click"))).toBe(true);
    expect(landOffered(sidebarLayout("mixed"), rule("hub", "click"))).toBe(true);
    expect(landOffered(sidebarLayout("orchestrator"), rule("defaults", "click"))).toBe(false);
  });
});
