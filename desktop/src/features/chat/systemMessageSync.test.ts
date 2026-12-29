// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { saveSystemMessageMode, watchSystemMessageMode } from "./prefs";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
const invoke = vi.fn().mockResolvedValue(true);
beforeEach(() => { vi.stubGlobal("isTauri", true); mockIPC(invoke); });
afterEach(() => { clearMocks(); vi.unstubAllGlobals(); invoke.mockClear(); });

it("sends the saved display preference when the chat reader subscribes", () => {
  saveSystemMessageMode("hide");
  invoke.mockClear();
  const stop = watchSystemMessageMode(() => {});
  expect(invoke).toHaveBeenCalledWith("relay_chat_set", { systemMessages: "hide" });
  stop();
});
it("syncs each display change without toggling chat relay", () => {
  for (const mode of ["all", "compact", "hide"] as const) {
    saveSystemMessageMode(mode);
    expect(invoke).toHaveBeenLastCalledWith("relay_chat_set", { systemMessages: mode });
  }
});
