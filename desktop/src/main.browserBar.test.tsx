// @vitest-environment happy-dom
import { act } from "react";
import ReactDOM, { type Root } from "react-dom/client";
import { clearMocks, mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { afterEach, expect, it, vi } from "vitest";
import { EMPTY_BROWSER_STATE } from "./v2/screens/Workspace/browserModel";

let root: Root | undefined;
// SAFETY: React's test flag enables act for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(async () => {
  await act(async () => root?.unmount());
  document.body.innerHTML = "";
  window.history.replaceState({}, "", "/");
  clearMocks(); vi.restoreAllMocks(); vi.unstubAllGlobals();
});
it("starts the real pop-out bar with the decoded project, without drills or storage migration", async () => {
  window.history.replaceState({}, "", "/?browser-bar=my%20project");
  document.body.innerHTML = '<div id="root"></div>';
  mockWindows("browser-project");
  const calls: { command: string; args: unknown }[] = [];
  mockIPC((command, args) => { calls.push({ command, args }); return command === "browser_state" ? EMPTY_BROWSER_STATE : null; }, { shouldMockEvents: true });
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  const remove = vi.spyOn(Storage.prototype, "removeItem");
  const create = ReactDOM.createRoot;
  vi.spyOn(ReactDOM, "createRoot").mockImplementation((el, options) => { root = create(el, options); return root; });
  await act(async () => { await import("./main"); await import("./v2/screens/Workspace/BrowserBar"); });
  await vi.waitFor(async () => {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
    expect(document.querySelector('button[aria-label="Put back into the Workspace"]')).not.toBeNull();
  });
  expect(calls).toContainEqual({ command: "browser_state", args: { project: "my project" } });
  expect(calls.some(c => JSON.stringify(c.args).includes("drill"))).toBe(false);
  expect(remove).not.toHaveBeenCalled();
});
