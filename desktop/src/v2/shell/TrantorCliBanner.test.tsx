// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TrantorCliBanner } from "./TrantorCliBanner";
import { trantorCliCompatibility, trantorCliUpdate } from "../../shared/api/client";
vi.mock("../../shared/api/client", () => ({ trantorCliCompatibility: vi.fn(), trantorCliUpdate: vi.fn() }));
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const old = { installed: "0.18.185", minimum: "0.18.186", compatible: false, reason: "Extensions management needs CLI 0.18.186" };
const current = { ...old, installed: old.minimum, compatible: true, reason: null };
let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(trantorCliCompatibility).mockResolvedValue(old);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });
const mount = () => act(async () => root.render(<TrantorCliBanner />));
const click = () => act(async () => host.querySelector<HTMLButtonElement>("button")!.click());

it("names the affected feature and only updates on a click, then shows a green check", async () => {
  vi.mocked(trantorCliUpdate).mockResolvedValue({ ok: true, output: "done", compatibility: current });
  await mount();
  expect(host.textContent).toContain("Extensions management");
  expect(host.textContent).toContain("Update CLI");
  expect(trantorCliUpdate).not.toHaveBeenCalled();
  await click();
  expect(trantorCliUpdate).toHaveBeenCalledTimes(1);
  expect(host.querySelector('[role="status"]')?.textContent).toContain("Compatibility check passed");
  await click();
  expect(host.textContent).toBe("");
});
it("stays quiet for a compatible CLI", async () => {
  vi.mocked(trantorCliCompatibility).mockResolvedValue(current);
  await mount(); expect(host.textContent).toBe("");
});
it("offers installation for a missing CLI", async () => {
  vi.mocked(trantorCliCompatibility).mockResolvedValue({ ...old, installed: null, reason: "CLI unavailable" });
  await mount(); expect(host.textContent).toContain("Update CLI");
});
it("keeps plugin failures visible even when the CLI is now compatible, and allows retry", async () => {
  vi.mocked(trantorCliUpdate).mockResolvedValue({ ok: false, output: "marketplace update failed", compatibility: current });
  await mount(); await click();
  expect(host.textContent).toContain("marketplace update failed");
  expect(host.textContent).toContain("Update CLI");
  expect(host.querySelector('[role="status"]')).toBeNull();
  await click(); expect(trantorCliUpdate).toHaveBeenCalledTimes(2);
});
it("shows invocation errors and permits retry", async () => {
  vi.mocked(trantorCliUpdate).mockRejectedValue(new Error("npm unavailable"));
  await mount(); await click();
  expect(host.textContent).toContain("npm unavailable");
  expect(host.textContent).toContain("Update CLI");
});
it("prevents duplicate clicks while the update is pending", async () => {
  let resolve!: (result: Awaited<ReturnType<typeof trantorCliUpdate>>) => void;
  vi.mocked(trantorCliUpdate).mockReturnValue(new Promise(r => { resolve = r; }));
  await mount(); await click(); await click();
  expect(trantorCliUpdate).toHaveBeenCalledTimes(1);
  expect(host.textContent).toContain("Updating");
  await act(async () => resolve({ ok: true, output: "done", compatibility: current }));
});
