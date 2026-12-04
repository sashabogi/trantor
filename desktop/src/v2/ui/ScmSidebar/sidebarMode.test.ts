import { describe, expect, it } from "vitest";
import { pendingFirst, sidebarLayout } from "./sidebarMode";

describe("sidebarLayout (#14730)", () => {
  it("only Developer stages and runs manual git; only Mixed leads with review", () => {
    expect(sidebarLayout("orchestrator")).toEqual({ staging: false, manualGit: false, reviewFirst: false });
    expect(sidebarLayout("mixed")).toEqual({ staging: false, manualGit: false, reviewFirst: true });
    expect(sidebarLayout("developer")).toEqual({ staging: true, manualGit: true, reviewFirst: false });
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
