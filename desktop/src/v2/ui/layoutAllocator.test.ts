// #14618: the allocator reserves every other pane's minimum and clamps desired sizes without changing them.
import { describe, expect, it } from "vitest";
import { CHROME, DEFAULT_SIZES, MINIMA, RAIL, allocateBottom, allocateColumns } from "./layoutAllocator";

const open = (desired: number) => ({ open: true, desired });
const closed = (desired: number) => ({ open: false, desired });

describe("allocateColumns", () => {
  it("defaults are 240 left and 340 chat, and both fit a roomy window as asked", () => {
    expect(DEFAULT_SIZES).toMatchObject({ left: 240, chat: 340 });
    const a = allocateColumns(1400, open(DEFAULT_SIZES.left), open(DEFAULT_SIZES.chat));
    expect(a).toEqual({ mode: "docked", left: 240, chat: 340, leftMax: 1400 - CHROME - 360 - 340, chatMax: 1400 - CHROME - 360 - 240 });
  });

  it("each splitter's max reserves the centre's 360 and the other column's current width", () => {
    const a = allocateColumns(1024, open(240), open(340));
    expect(a.leftMax).toBe(1000 - 360 - 340);
    expect(a.chatMax).toBe(1000 - 360 - 240);
    expect(a.leftMax + a.chat + MINIMA.center + CHROME).toBe(1024);
  });

  it("a closed column reserves only its rail", () => {
    expect(allocateColumns(1024, closed(240), open(900)).chat).toBe(1000 - 360 - RAIL.left);
    expect(allocateColumns(1024, open(900), closed(340)).left).toBe(1000 - 360 - RAIL.chat);
  });

  it("never goes below a column's minimum, whatever was desired", () => {
    const a = allocateColumns(1400, open(10), open(10));
    expect(a.left).toBe(MINIMA.left);
    expect(a.chat).toBe(MINIMA.chat);
  });

  it("an oversized pair shrinks in proportion to its slack and the centre keeps 360", () => {
    // 716 spare for 300 + 500: 84 too many, cut 120:180 from the slack above each minimum.
    const a = allocateColumns(1100, open(300), open(500));
    expect(a.mode).toBe("docked");
    expect(a.left + a.chat).toBe(1100 - CHROME - MINIMA.center);
    expect(a.left).toBe(300 - Math.round(84 * 120 / 300));
    expect(a.chat).toBe(500 - (84 - Math.round(84 * 120 / 300)));
  });

  it("clamping is a function of the window: the desired size comes back when room does", () => {
    const desired = open(560);
    expect(allocateColumns(900, closed(240), desired).chat).toBe(876 - 360 - RAIL.left);
    expect(allocateColumns(1400, closed(240), desired).chat).toBe(560);
  });

  it("below the sum of the minima the columns become drawers with their saved widths", () => {
    const edge = MINIMA.left + MINIMA.center + MINIMA.chat + CHROME;
    expect(allocateColumns(edge, open(240), open(340)).mode).toBe("docked");
    const a = allocateColumns(edge - 1, open(240), open(340));
    expect(a).toMatchObject({ mode: "drawers", left: 240, chat: 340 });
    expect(allocateColumns(edge - 1, closed(240), closed(340)).mode).toBe("drawers");
  });

  it("a drawer is never wider than the workspace but never under its minimum", () => {
    const a = allocateColumns(500, open(900), open(900));
    expect(a.left).toBe(500 - CHROME);
    expect(allocateColumns(200, open(240), open(340)).chat).toBe(MINIMA.chat);
  });
});

describe("allocateBottom", () => {
  it("keeps desired height independent from temporary container clamps", () => {
    const desired = 500;
    for (const column of [366, 600, 1000]) {
      const allocation = allocateBottom(column, desired);
      expect(allocation.height).toBeLessThanOrEqual(column - MINIMA.editor - 6);
      expect(allocation.height).toBeGreaterThanOrEqual(MINIMA.bottom);
    }
    expect(allocateBottom(600, desired).height).toBe(354);
    expect(allocateBottom(1000, desired).height).toBe(desired);
  });

  it("defaults to 220, keeps at least 120 and always leaves the editor 240 plus the gutter", () => {
    expect(DEFAULT_SIZES.bottom).toBe(220);
    expect(allocateBottom(1000, 220)).toEqual({ height: 220, min: 120, max: 1000 - 240 - 6 });
    expect(allocateBottom(1000, 5000).height).toBe(754);
    expect(allocateBottom(1000, 10).height).toBe(120);
    expect(allocateBottom(300, 220).height).toBe(120);
  });

  it("yields more height when Live stands above the bottom panel (#19103)", () => {
    expect(allocateBottom(558, 220, MINIMA.live + 40)).toEqual({ height: 192, min: 120, max: 192 });
  });
});
