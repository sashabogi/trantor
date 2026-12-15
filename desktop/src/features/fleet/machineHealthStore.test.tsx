// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { HubClient } from "../../shared/api/client";
import { useMachinesHealth } from "./MachineHealth";
import { LocalMachineSettings } from "../../v2/screens/Settings/OperatorSettings";

// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement;
let root: Root;
const client = new HubClient("http://localhost:4477");
function Reading({ id }: { id: string }) { const report = useMachinesHealth(client); return <output data-reading={id}>{report?.machines[0]?.cpuPct}</output>; }
beforeEach(() => { vi.useFakeTimers(); localStorage.clear(); host = document.createElement("div"); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); vi.useRealTimers(); vi.restoreAllMocks(); localStorage.clear(); });
it("shares the current heartbeat with late-mounted screens, polls once, and stops on unmount", async () => {
  let pct = 685;
  const read = vi.spyOn(HubClient.prototype, "machinesHealth").mockImplementation(async () => ({ staleAfterMs: 90000, machines: [{ machine: "studio-mac", cpuPct: pct, memUsed: 1, memTotal: 2, ts: Date.now() }] }));
  await act(async () => { root.render(<Reading id="shell" />); });
  expect(read).toHaveBeenCalledTimes(1);
  pct = 446;
  await act(async () => { root.render(<><Reading id="shell" /><Reading id="home" /><Reading id="agents" /></>); });
  expect(read).toHaveBeenCalledTimes(1);
  expect([...host.querySelectorAll("output")].map(el => el.textContent)).toEqual(["685", "685", "685"]);
  await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
  expect(read).toHaveBeenCalledTimes(2);
  expect([...host.querySelectorAll("output")].map(el => el.textContent)).toEqual(["446", "446", "446"]);
  act(() => { root.render(null); });
  await act(async () => { await vi.advanceTimersByTimeAsync(60000); });
  expect(read).toHaveBeenCalledTimes(2);
});
it("the Machines Settings control changes the shared refresh cadence", async () => {
  const read = vi.spyOn(HubClient.prototype, "machinesHealth").mockResolvedValue({ machines: [], staleAfterMs: 90000 });
  await act(async () => { root.render(<><Reading id="shell" /><LocalMachineSettings query="load meter refresh" /></>); });
  const select = host.querySelector<HTMLSelectElement>('select[aria-label="Machine load refresh"]');
  expect(select).not.toBeNull();
  act(() => { if (select) { select.value = "60000"; select.dispatchEvent(new Event("change", { bubbles: true })); } });
  await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
  expect(read).toHaveBeenCalledTimes(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(50000); });
  expect(read).toHaveBeenCalledTimes(2);
});
