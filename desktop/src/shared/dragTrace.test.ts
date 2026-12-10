// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { createDragTrace } from "./dragTrace";

describe("drag lifecycle traces (#15451)", () => {
  it("bounds logging and scale reads while preserving the last unlogged over point", async () => {
    const lines: string[] = [];
    let reads = 0;
    const trace = createDragTrace("pane(test)", line => lines.push(line), async () => { reads += 1; return 2; });
    await trace({ type: "enter", position: { x: 10, y: 20 } });
    await trace({ type: "enter", position: { x: 10, y: 20 } });
    for (let x = 0; x < 1000; x += 1) await trace({ type: "over", position: { x, y: 30 } });
    await trace({ type: "leave" });
    await trace({ type: "leave" });
    expect(reads).toBe(3);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain("phase=enter point=10,20 point_source=event");
    expect(lines[1]).toContain("phase=over point=0,30");
    expect(lines[2]).toContain("phase=leave point=999,30 point_source=last");
    expect(lines.every(line => line.includes("scale=2"))).toBe(true);
  });

  it("rearms after drops and cancellations, including subscriptions that start mid-drag", async () => {
    const lines: string[] = [];
    const trace = createDragTrace("composer2", line => lines.push(line), async () => 1);
    for (const type of ["drop", "leave", "drop"] as const) {
      await trace({ type: "over", position: { x: -40, y: 1200 } });
      await trace({ type, position: type === "drop" ? { x: 50, y: 60 } : undefined });
      await trace({ type });
    }
    expect(lines).toHaveLength(6);
    expect(lines.filter(line => line.includes("phase=over"))).toHaveLength(3);
    expect(lines.filter(line => line.includes("phase=drop point=50,60 point_source=event"))).toHaveLength(2);
  });

  it("records missing points and failed scale reads without inventing geometry", async () => {
    const lines: string[] = [];
    const trace = createDragTrace("composer2", line => lines.push(line), async () => { throw new Error("window gone"); });
    await trace({ type: "leave" });
    expect(lines[0]).toContain("point=unknown point_source=none");
    expect(lines[0]).toContain("scale=unknown");
  });

  it("keeps listeners independent and reads the current scale again on the next drag", async () => {
    const lines: string[] = [];
    let scale = 2;
    const composer = createDragTrace("composer2", line => lines.push(line), async () => scale);
    const pane = createDragTrace("pane(test)", line => lines.push(line), async () => scale);
    await composer({ type: "over", position: { x: 10, y: 20 } });
    await pane({ type: "over", position: { x: 10, y: 20 } });
    await composer({ type: "drop", position: { x: 10, y: 20 } });
    await composer({ type: "leave" });
    scale = 1;
    await composer({ type: "enter", position: { x: 11, y: 21 } });
    await composer({ type: "over", position: { x: 12, y: 22 } });
    expect(lines).toHaveLength(6);
    expect(lines[1]).toContain("frontend pane(test)");
    expect(lines[3]).toContain("phase=leave point=10,20 point_source=last");
    expect(lines[5]).toContain("scale=1");
  });

  it("suppresses repeated updates even while the first scale lookup is pending", async () => {
    const lines: string[] = [];
    let finish: ((scale: number) => void) | undefined;
    const scale = new Promise<number>(resolve => { finish = resolve; });
    let reads = 0;
    const trace = createDragTrace("composer2", line => lines.push(line), () => { reads += 1; return scale; });
    const first = trace({ type: "over", position: { x: 1, y: 2 } });
    await trace({ type: "over", position: { x: 3, y: 4 } });
    expect(reads).toBe(1);
    finish?.(2);
    await first;
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("point=1,2");
  });
});
