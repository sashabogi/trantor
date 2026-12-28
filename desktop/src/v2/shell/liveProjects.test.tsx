// @vitest-environment happy-dom
// A herdr that answered too late emptied the list, and every project showed "No orchestrator is running".
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { HubClient } from "../../shared/api/client";
import { useLiveProjects, useProjects, useProjectActivity } from "./useShellData";

let root: Root;
let host: HTMLDivElement;
let answer: () => Record<string, string>;
function Live() { return <span>{useLiveProjects().live.join(",") || "none"}</span>; }
const tick = () => act(async () => { await vi.advanceTimersByTimeAsync(10_000); });

beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  answer = () => ({ alpha: "working", beta: "idle" });
  mockIPC(command => command === "orchestrator_states" ? answer() : command === "known_projects" ? ["alpha", "beta"] : null);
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


it("reads activity on the 45-second known-project poll and accepts an older hub without stamps", async () => {
  let projects: { project: string; activeAt?: number }[] = [{ project: "alpha", activeAt: 100 }, { project: "beta" }];
  const transport = vi.fn(async () => ({ status: 200, body: JSON.stringify({ projects }) }));
  const client = new HubClient("http://fixture", transport);
  let activity: Record<string, number> = {};
  function Snapshot() { activity = useProjectActivity(client, useProjects().poll); return null; }
  await act(async () => root.render(<Snapshot />));
  expect(activity).toEqual({ alpha: 100 });
  expect(transport).toHaveBeenCalledTimes(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(44_999); });
  expect(transport).toHaveBeenCalledTimes(1);
  projects = [{ project: "alpha", activeAt: 200 }, { project: "beta", activeAt: 0 }];
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(activity).toEqual({ alpha: 200, beta: 0 });
  projects = [{ project: "alpha" }, { project: "beta" }];
  await act(async () => { await vi.advanceTimersByTimeAsync(45_000); });
  expect(activity).toEqual({});
});

it("a late activity response cannot undo a newer poll or hold up local sessions", async () => {
  let first!: (reply: { status: number; body: string }) => void;
  const transport = vi.fn().mockImplementationOnce(() => new Promise(resolve => { first = resolve; }))
    .mockResolvedValue({ status: 200, body: JSON.stringify({ projects: [{ project: "alpha", activeAt: 200 }] }) });
  const client = new HubClient("http://fixture", transport);
  let activity: Record<string, number> = {};
  function Snapshot() { const data = useLiveProjects(); activity = useProjectActivity(client, useProjects().poll); return <span>{data.live.join(",")}</span>; }
  await act(async () => root.render(<Snapshot />));
  expect(host.textContent).toBe("alpha,beta");
  await tick();
  expect(activity).toEqual({});
  expect(transport).toHaveBeenCalledTimes(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(35_000); });
  expect(activity).toEqual({ alpha: 200 });
  await act(async () => first({ status: 200, body: JSON.stringify({ projects: [{ project: "alpha", activeAt: 100 }] }) }));
  expect(activity).toEqual({ alpha: 200 });
});

it("asks only about working projects what they wait for, and drops it when they get on (#18736)", async () => {
  const retry = { cause: "connection", attempt: 6, of: 10 };
  let waiting = true;
  const asked: unknown[] = [];
  mockIPC((command, args) => {
    if (command === "orchestrator_states") return { alpha: "working", beta: "idle" };
    if (command !== "orchestrator_retries") return null;
    asked.push(args);
    return waiting ? { alpha: retry } : {};
  });
  function Waits() { return <span>{JSON.stringify(useLiveProjects().retries)}</span>; }
  await act(async () => { root.render(<Waits />); await vi.advanceTimersByTimeAsync(0); });
  expect(host.textContent).toBe(JSON.stringify({ alpha: retry }));
  expect(asked[0]).toEqual({ projects: ["alpha"] });
  waiting = false;
  await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
  expect(host.textContent).toBe("{}");
});
