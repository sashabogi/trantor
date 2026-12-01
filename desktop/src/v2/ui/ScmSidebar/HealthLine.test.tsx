// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { HealthLine, releaseLabel } from "./HealthLine";
import { ciFailed, ciPollDelay, type CiStatus } from "../../shell/ciStatus";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement;
let root: Root;
let calls: { command: string; args: unknown }[];
let ci: CiStatus;
beforeEach(() => {
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => undefined, removeItem: () => undefined });
  calls = [];
  ci = { sha: "a", tag: "app-v2", hasRemote: true, localCheckout: true, tagPublishedAt: new Date(Date.now() - 3_600_000).toISOString(), ci: { state: "red", failing: "Lint", url: "https://github.com/x/runs/1" } };
  mockIPC((command, args) => { calls.push({ command, args }); return command === "ci_status" ? JSON.stringify(ci) : null; });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); clearMocks(); vi.unstubAllGlobals(); });

it("shows CI, the release tag and its age, and opens the run link", async () => {
  await act(async () => { root.render(<HealthLine project="trantor" />); });
  expect(host.textContent).toContain("Lint");
  expect(host.textContent).toContain("released app-v2 · 1h ago");
  await act(async () => host.querySelector("button")?.click());
  expect(calls.find(c => c.command === "plugin:opener|open_url")?.args).toMatchObject({ url: "https://github.com/x/runs/1" });
});

it("renders nothing without a remote and flags only a failed run", async () => {
  ci = { ...ci, hasRemote: false, ci: null };
  await act(async () => { root.render(<HealthLine project="trantor" />); });
  expect(host.textContent).toBe("");
  expect(releaseLabel(ci)).toBeNull();
  expect(ciFailed({ ...ci, hasRemote: true, ci: { state: "red" } })).toBe(true);
  expect(ciFailed({ ...ci, hasRemote: true, ci: { state: "green" } })).toBe(false);
  expect(ciFailed(null)).toBe(false);
});

it("polls CI every minute while running and every five when settled", () => {
  expect(ciPollDelay({ ...ci, ci: { state: "running" } })).toBe(60_000);
  expect(ciPollDelay({ ...ci, ci: { state: "green" } })).toBe(300_000);
  expect(ciPollDelay(null)).toBe(300_000);
});
