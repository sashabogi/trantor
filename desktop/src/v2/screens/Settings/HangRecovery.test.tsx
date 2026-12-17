// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { checkpoint, LAYOUT_KEY, PROJECT_KEY, restoreWorkspace } from "../../shell/hangRecovery";
import { stubMemoryStorage } from "../../ui/memoryStorage.testkit";
import { GeneralPage } from "./GeneralPages";
import { filterSections } from "./sections";

beforeEach(() => {
  stubMemoryStorage();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});
afterEach(() => { clearMocks(); vi.unstubAllGlobals(); });

it("reads and changes the native timeout through searchable General settings", async () => {
  let seconds = 20;
  mockIPC((command, args) => {
    if (command !== "hang_timeout") throw new Error(command);
    if (args && "seconds" in args) seconds = Number(args.seconds);
    return seconds;
  });
  expect(filterSections("hang recovery").map(s => s.id)).toContain("general");
  const host = document.createElement("div");
  const root = createRoot(host);
  await act(async () => root.render(<GeneralPage query="hang recovery" />));
  const select = host.querySelector("select");
  expect(select?.value).toBe("20");
  if (!select) throw new Error("missing timeout");
  await act(async () => {
    select.value = "60";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(seconds).toBe(60);
  expect(select.value).toBe("60");
  act(() => root.unmount());
});

it("repopulates the project and grid before shell startup without changing a pinned window's project", async () => {
  const saved = { project: "work", screen: "workspace", layout: "grid" };
  const ipc = vi.fn((command: string) => command === "hang_restore" ? saved : null);
  mockIPC(ipc);
  localStorage.setItem(LAYOUT_KEY, "grid");
  checkpoint("work", "workspace");
  expect(ipc).toHaveBeenCalledWith("hang_checkpoint", { workspace: saved });
  localStorage.clear();
  expect(await restoreWorkspace("other")).toBeNull();
  expect(localStorage.getItem(PROJECT_KEY)).toBeNull();
  expect(await restoreWorkspace(null)).toEqual(saved);
  expect(localStorage.getItem(PROJECT_KEY)).toBe("work");
  expect(localStorage.getItem(LAYOUT_KEY)).toBe("grid");
});
