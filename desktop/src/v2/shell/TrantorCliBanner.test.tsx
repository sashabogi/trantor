// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { emit, TauriEvent } from "@tauri-apps/api/event";
import { clearMocks, mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { TrantorCliBanner, TRANTOR_CLI_RECHECK_INTERVAL_MS } from "./TrantorCliBanner";
import type { trantorCliCompatibility, trantorCliUpdate } from "../../shared/api/client";
import { createConfigApi } from "../../shared/api/config";
import { providerStatus } from "../../features/settings/providers/providerStatus";
import { createAgentSettingsApi } from "../../features/settings/agents/agentSettings";
const api = { compatibility: vi.fn<typeof trantorCliCompatibility>(), update: vi.fn<typeof trantorCliUpdate>() };
// SAFETY: React reads this test-only global to enable act checks; assigning it creates the boolean property.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const old = { installed: "0.18.185", minimum: "0.18.186", compatible: false, reason: "Extensions management needs CLI 0.18.186" };
const current = { ...old, installed: old.minimum, compatible: true, reason: null };
let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.resetAllMocks();
  api.compatibility.mockResolvedValue(old);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); clearMocks(); vi.restoreAllMocks(); vi.useRealTimers(); });
const mount = () => act(async () => root.render(<TrantorCliBanner api={api} />));
const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
const click = () => act(async () => host.querySelector<HTMLButtonElement>("button")!.click());
const focus = () => act(async () => { window.dispatchEvent(new Event("focus")); await Promise.resolve(); });

it("names the affected feature and only updates on a click, then shows a green check", async () => {
  api.update.mockResolvedValue({ ok: true, output: "done", compatibility: current });
  await mount();
  expect(host.textContent).toContain("Extensions management");
  expect(host.textContent).toContain("Update CLI");
  expect(api.update).not.toHaveBeenCalled();
  await click();
  expect(api.update).toHaveBeenCalledTimes(1);
  expect(host.querySelector('[role="status"]')?.textContent).toContain("Compatibility check passed");
  await click();
  expect(host.textContent).toBe("");
});
it("stays quiet for a compatible CLI", async () => {
  api.compatibility.mockResolvedValue(current);
  await mount(); expect(host.textContent).toBe("");
});
it("offers installation for a missing CLI", async () => {
  api.compatibility.mockResolvedValue({ ...old, installed: null, reason: "CLI unavailable" });
  await mount(); expect(host.textContent).toContain("Update CLI");
});
it("keeps plugin failures visible even when the CLI is now compatible, and allows retry", async () => {
  api.update.mockResolvedValue({ ok: false, output: "marketplace update failed", compatibility: current });
  await mount(); await click();
  expect(host.textContent).toContain("marketplace update failed");
  expect(host.textContent).toContain("Update CLI");
  expect(host.querySelector('[role="status"]')).toBeNull();
  await click(); expect(api.update).toHaveBeenCalledTimes(2);
});
it("shows invocation errors and permits retry", async () => {
  api.update.mockRejectedValue(new Error("npm unavailable"));
  await mount(); await click();
  expect(host.textContent).toContain("npm unavailable");
  expect(host.textContent).toContain("Update CLI");
});
it("prevents duplicate clicks while the update is pending", async () => {
  let resolve!: (result: Awaited<ReturnType<typeof trantorCliUpdate>>) => void;
  api.update.mockReturnValue(new Promise(r => { resolve = r; }));
  await mount(); await click(); await click();
  expect(api.update).toHaveBeenCalledTimes(1);
  expect(host.textContent).toContain("Updating");
  await act(async () => resolve({ ok: true, output: "done", compatibility: current }));
});
it("clears the banner after a passing recheck when the window regains focus", async () => {
  await mount();
  expect(host.querySelector("[data-trantor-cli-banner]")).not.toBeNull();
  api.compatibility.mockResolvedValue(current);
  await focus();
  expect(api.compatibility).toHaveBeenCalledTimes(2);
  expect(host.querySelector("[data-trantor-cli-banner]")).toBeNull();
  expect(host.textContent).toBe("");
});
it("rechecks on Tauri window focus change when focused becomes true, ignores blur, and unlistens on unmount", async () => {
  mockWindows("main");
  mockIPC(() => null, { shouldMockEvents: true });
  await mount();
  await flush();
  expect(api.compatibility).toHaveBeenCalledTimes(1);
  expect(host.querySelector("[data-trantor-cli-banner]")).not.toBeNull();

  api.compatibility.mockResolvedValue(current);
  await act(async () => { await emit(TauriEvent.WINDOW_BLUR); });
  await flush();
  expect(api.compatibility).toHaveBeenCalledTimes(1);
  expect(host.querySelector("[data-trantor-cli-banner]")).not.toBeNull();

  await act(async () => { await emit(TauriEvent.WINDOW_FOCUS); });
  await flush();
  expect(api.compatibility).toHaveBeenCalledTimes(2);
  expect(host.querySelector("[data-trantor-cli-banner]")).toBeNull();
  expect(host.textContent).toBe("");

  await act(async () => root.unmount());
  root = createRoot(host);
  await flush();
  await act(async () => { await emit(TauriEvent.WINDOW_FOCUS); });
  await flush();
  expect(api.compatibility).toHaveBeenCalledTimes(2);
});
it("unlistens from Tauri window focus if unmounted before subscription resolves", async () => {
  mockWindows("main");
  const unlistenEvents: string[] = [];
  let resolveListen!: () => void;
  let listenCalls = 0;
  mockIPC((cmd, args) => {
    if (cmd === "plugin:event|listen") {
      listenCalls += 1;
      // SAFETY: plugin:event|listen receives { event, target, handler } from @tauri-apps/api/event.
      const { handler } = (args ?? {}) as { handler: number };
      if (listenCalls === 1) {
        return new Promise<number>(resolve => { resolveListen = () => resolve(handler); });
      }
      return handler;
    }
    if (cmd === "plugin:event|unlisten") {
      // SAFETY: plugin:event|unlisten receives { event, eventId } from @tauri-apps/api/event.
      const { event } = (args ?? {}) as { event: string };
      unlistenEvents.push(event);
      return null;
    }
    return null;
  });
  await mount();
  await act(async () => root.unmount());
  root = createRoot(host);
  await act(async () => { resolveListen(); });
  await flush();
  expect(unlistenEvents).toEqual([TauriEvent.WINDOW_FOCUS, TauriEvent.WINDOW_BLUR]);
});
it("rechecks when returning to visible, not while hidden", async () => {
  let state: DocumentVisibilityState = "hidden";
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => state);
  await mount();
  api.compatibility.mockResolvedValue(current);
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); await Promise.resolve(); });
  expect(api.compatibility).toHaveBeenCalledTimes(1);
  expect(host.querySelector("[data-trantor-cli-banner]")).not.toBeNull();
  state = "visible";
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); await Promise.resolve(); });
  expect(api.compatibility).toHaveBeenCalledTimes(2);
  expect(host.querySelector("[data-trantor-cli-banner]")).toBeNull();
});
it("rechecks on the 10-minute timer and clears the banner once compatible", async () => {
  vi.useFakeTimers();
  expect(TRANTOR_CLI_RECHECK_INTERVAL_MS).toBe(10 * 60 * 1000);
  await mount();
  expect(api.compatibility).toHaveBeenCalledTimes(1);
  expect(host.querySelector("[data-trantor-cli-banner]")).not.toBeNull();

  api.compatibility.mockResolvedValue(current);
  await act(async () => { await vi.advanceTimersByTimeAsync(TRANTOR_CLI_RECHECK_INTERVAL_MS - 1); });
  expect(api.compatibility).toHaveBeenCalledTimes(1);
  expect(host.querySelector("[data-trantor-cli-banner]")).not.toBeNull();

  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(api.compatibility).toHaveBeenCalledTimes(2);
  expect(host.querySelector("[data-trantor-cli-banner]")).toBeNull();
});
it("rechecks right after a trantor CLI call fails the compatibility check", async () => {
  await mount();
  expect(api.compatibility).toHaveBeenCalledTimes(1);

  api.compatibility.mockResolvedValueOnce(current);
  const failingConfig = createConfigApi(async () => {
    throw new Error("trantor CLI 0.18.185 is older than this app needs (0.18.186)");
  });
  await act(async () => {
    await expect(failingConfig.configGet("publishUsage")).rejects.toThrow("older than this app needs");
  });
  expect(api.compatibility).toHaveBeenCalledTimes(2);
  expect(host.querySelector("[data-trantor-cli-banner]")).toBeNull();

  api.compatibility.mockResolvedValueOnce(old);
  await act(async () => {
    await providerStatus({
      compatibility: async () => current,
      status: async () => { throw new Error("trantor CLI 0.18.185 is older than this app needs (0.18.186)"); },
    });
  });
  expect(api.compatibility).toHaveBeenCalledTimes(3);
  expect(host.querySelector("[data-trantor-cli-banner]")).not.toBeNull();

  api.compatibility.mockResolvedValueOnce(current);
  const failingAgents = createAgentSettingsApi(
    async () => current,
    async () => { throw new Error("trantor CLI 0.18.185 is older than this app needs (0.18.186)"); },
  );
  await act(async () => {
    await expect(failingAgents.status()).rejects.toThrow("older than this app needs");
  });
  expect(api.compatibility).toHaveBeenCalledTimes(4);
  expect(host.querySelector("[data-trantor-cli-banner]")).toBeNull();

  const unrelatedFailure = createConfigApi(async () => { throw new Error("Disk is read-only"); });
  await act(async () => {
    await expect(unrelatedFailure.configGet("publishUsage")).rejects.toThrow("Disk is read-only");
  });
  expect(api.compatibility).toHaveBeenCalledTimes(4);
});
it("clears a prior failed update message once a recheck passes", async () => {
  api.update.mockRejectedValue(new Error("npm unavailable"));
  await mount();
  await click();
  expect(host.textContent).toContain("npm unavailable");
  api.compatibility.mockResolvedValue(current);
  await focus();
  expect(host.querySelector("[data-trantor-cli-banner]")).toBeNull();
});
it("stops timer and listeners once unmounted", async () => {
  vi.useFakeTimers();
  await mount();
  await act(async () => root.unmount());
  root = createRoot(host);
  await act(async () => { await vi.advanceTimersByTimeAsync(TRANTOR_CLI_RECHECK_INTERVAL_MS); });
  await focus();
  expect(api.compatibility).toHaveBeenCalledTimes(1);
});
