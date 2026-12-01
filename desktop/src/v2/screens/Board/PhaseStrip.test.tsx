// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { ProjectPhase } from "../../../shared/api/client";
import { phaseProgress } from "./phase";
import { PhaseStrip } from "./PhaseStrip";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const phase = (key: string, statuses: string[], goal = ""): ProjectPhase =>
  ({ key, goal, crew: statuses.map((status, id) => ({ id, title: `Card ${id}`, status })), orchestrators: [] });
let host: HTMLDivElement;
let root: Root;
beforeEach(() => { host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); });

it("chooses current work by status and newest card activity across both groups", () => {
  const old = phase("stabilize", ["todo"]); old.crew[0].ts = 900;
  const live = phase("live", ["doing", "done"], "Ship the header"); live.crew[0].ts = 100; live.crew[0].updated = 800;
  const stale = phase("stale", ["doing"]); stale.crew[0].ts = 200;
  expect(phaseProgress([live, stale, old])).toMatchObject({ goal: "Ship the header", done: 1, total: 2, fraction: 0.5 });
  stale.crew[0].updated = 1000;
  expect(phaseProgress([live, stale, old])?.goal).toBe("stale");
  expect(phaseProgress([phase("empty", [])])).toBeNull();
});

it("shows the phase goal and progress at the top of the Board, nothing without cards", async () => {
  await act(async () => { root.render(<PhaseStrip data={{ brief: "", phases: [phase("P1", ["done", "todo"], "Build the band")] }} />); });
  expect(host.textContent).toContain("Phase goal · 1 of 2");
  expect(host.textContent).toContain("Build the band");
  expect(host.querySelector("[data-fraction]")?.getAttribute("data-fraction")).toBe("0.5");
  await act(async () => { root.render(<PhaseStrip data={{ brief: "", phases: [] }} />); });
  expect(host.textContent).toBe("");
});
