// @vitest-environment happy-dom
// A herdr that answered too late emptied the list, and every project showed "No orchestrator is running".
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useLiveProjects } from "./useShellData";

let root: Root;
let host: HTMLDivElement;
let answer: () => Record<string, string>;
function Live() { return <span>{useLiveProjects().live.join(",") || "none"}</span>; }
const tick = () => act(async () => { await vi.advanceTimersByTimeAsync(10_000); });

beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  answer = () => ({ alpha: "working", beta: "idle" });
  mockIPC(command => command === "orchestrator_states" ? answer() : null);
  host = document.createElement("div");
  root = createRoot(host);
  await act(async () => { root.render(<Live />); await vi.advanceTimersByTimeAsync(0); });
});
afterEach(async () => {
  await act(async () => root.unmount());
  clearMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("keeps every session it knows while herdr is too slow, and believes the next answer", async () => {
  expect(host.textContent).toBe("alpha,beta");
  answer = () => { throw "slow"; };
  await tick();
  await tick();
  expect(host.textContent).toBe("alpha,beta");
  answer = () => ({ beta: "idle" });
  await tick();
  expect(host.textContent).toBe("beta");
});

it("shows no session when herdr is not there", async () => {
  answer = () => { throw "herdr agent list failed"; };
  await tick();
  expect(host.textContent).toBe("none");
});
