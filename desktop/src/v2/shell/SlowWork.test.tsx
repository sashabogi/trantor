// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { emit } from "@tauri-apps/api/event";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { SlowWork } from "./SlowWork";

// SAFETY: React reads its test flag from globalThis.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement;
let root: Root;
beforeEach(async () => {
  mockIPC(() => undefined, { shouldMockEvents: true });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => root.render(<SlowWork />));
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); clearMocks(); });
const news = (id: number, text: string, running: boolean) => act(async () => { await emit("slow-work", { id, text, running }); });

it("names each change that still runs until it ends", async () => {
  expect(host.textContent).toBe("");
  await news(1, "Still committing in demo", true);
  await news(2, "Still pushing in other", true);
  expect(host.querySelector('[role="status"]')?.textContent).toContain("Still committing in demo");
  await news(1, "Still committing in demo", false);
  expect(host.textContent).not.toContain("committing");
  expect(host.textContent).toContain("Still pushing in other");
  await news(2, "Still pushing in other", false);
  expect(host.textContent).toBe("");
});
