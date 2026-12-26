// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { machineApi } from "../../../features/machines/api";
import { createOnboardingStore } from "../../../features/machines/onboardingStore";
import type { Row, Stream } from "../../../features/machines/onboardingTypes";
import { MachineAdd, MachineProgress } from "./MachineAdd";
const readScript = vi.fn<(account?: string) => Promise<string>>();
// SAFETY: React's DOM test flag enables act diagnostics in this fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement;
let root: Root;
let calls: { args: string[]; row: (row: Row) => void; finish: () => void }[];
let store: ReturnType<typeof createOnboardingStore>;
beforeEach(() => {
  host = document.createElement("div"); document.body.append(host); root = createRoot(host); calls = [];
  const stream: Stream = (args, row) => {
    let finish = () => {};
    const done = new Promise<void>(resolve => { finish = resolve; });
    calls.push({ args, row, finish });
    return { done, cancel: async () => { finish(); } };
  };
  store = createOnboardingStore(stream);
  vi.spyOn(machineApi, "tailnet").mockResolvedValue({ devices: [
    { id: "node-1", host: "Office computer", os: "macOS", online: true, ssh: "100.64.0.2" },
    { id: "node-2", host: "Build computer", os: "Linux", online: false, ssh: "100.64.0.3" },
  ] });
  readScript.mockResolvedValue("# preview\n# placeholders only");
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.useRealTimers(); });
const mount = async (device?: string) => { await act(async () => { root.render(<MachineAdd projects={["demo", "notes"]} device={device} store={store} readScript={readScript} onClose={() => root.render(<p>Closed</p>)} />); }); };
function button(label: string) {
  const found = [...host.querySelectorAll("button")].find(button => button.textContent === label);
  if (!found) throw new Error(`Missing button ${label}`);
  return found;
}
const click = async (label: string) => { await act(async () => { button(label).click(); }); };
it("shows offline instructions, prefills the name and checks open projects", async () => {
  await mount();
  expect(host.textContent).toContain("macOS · Online"); expect(host.textContent).toContain("Linux · Offline");
  expect(host.textContent).toContain("Turn it on first"); expect(button("Build computer").disabled).toBe(true);
  await click("Office computer");
  expect(host.querySelector<HTMLInputElement>('input:not([type="checkbox"])')?.value).toBe("Office computer");
  expect(host.querySelectorAll('input[type="checkbox"]:checked')).toHaveLength(2);
  await click("Get the line");
  expect(calls[0].args).toEqual(["invite", "--device", "node-1", "--name", "Office computer"]);
});
it("passes the existing ordinary account only when chosen", async () => {
  await mount(); await click("Office computer");
  await act(async () => {
    const select = host.querySelector('select[aria-label="Account for agents"]');
    if (!(select instanceof HTMLSelectElement)) throw new Error("Missing account choice");
    select.value = "existing"; select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(button("Get the line").disabled).toBe(true);
  await act(async () => {
    const input = [...host.querySelectorAll("input")].find(input => input.getAttribute("autocapitalize") === "none");
    if (!input) throw new Error("Missing account name");
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(input, "worker"); input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click("Get the line"); expect(calls[0].args.slice(-2)).toEqual(["--account", "worker"]);
});
it("shows the expiring line and a read-only scrolling script preview", async () => {
  vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
  await mount(); await click("Office computer"); await click("Get the line");
  await act(async () => calls[0].row({ state: "waiting", command: "fixture line to paste", expiresAt: Date.now() + 90_000 }));
  expect(host.textContent).toContain("Waiting for Office computer"); expect(host.textContent).toContain("Time left: 1:30");
  await click("Read the script");
  expect(readScript).toHaveBeenCalledWith(undefined);
  const preview = host.querySelector('pre[aria-label="Setup script preview"]');
  expect(preview?.textContent).toContain("placeholders only"); expect(preview?.getAttribute("tabindex")).toBe("0");
  expect(preview?.className).toContain("overflow-auto"); expect(host.querySelector("textarea")).toBeNull();
  await act(async () => { calls[0].row({ state: "expired" }); calls[0].finish(); });
  expect(host.querySelector('pre[aria-label="Line to paste"]')).toBeNull();
  expect(button("New line").disabled).toBe(false);
});
it("Later leaves setup running and the same steps appear on the card and on reopen", async () => {
  await mount(); await click("Office computer"); await click("Get the line");
  await act(async () => { calls[0].row({ state: "checked", label: "studio" }); calls[0].finish(); });
  await act(async () => calls[1].row({ id: "node", state: "running" }));
  expect(host.textContent).toContain("Working…"); await click("Later");
  expect(store.get("node-1")?.busy).toBe(true);
  await act(async () => {
    const flow = store.get("node-1"); if (!flow) throw new Error("Missing flow");
    root.render(<MachineProgress flow={flow} store={store} onOpen={() => {}} />);
  });
  expect(host.textContent).toContain("Setting up"); expect(host.textContent).toContain("NodeWorking…");
  await mount("node-1"); expect(host.textContent).toContain("NodeWorking…"); expect(calls).toHaveLength(2);
});
it("can continue setup after joining even when the first check failed", async () => {
  await mount(); await click("Office computer"); await click("Get the line");
  await act(async () => { calls[0].row({ state: "joined", label: "studio", ssh: "worker@studio" }); calls[0].row({ state: "failed", reason: "The first check failed" }); calls[0].finish(); });
  expect([...host.querySelectorAll("button")].some(button => button.textContent === "New line")).toBe(false);
  await click("Check and continue setup"); expect(calls[1].args[0]).toBe("setup");
});
it("gives a contextual discovery error and allows retry", async () => {
  vi.mocked(machineApi.tailnet).mockRejectedValueOnce(new Error("raw diagnostic"));
  await mount(); expect(host.textContent).toContain("Check Tailscale"); expect(host.textContent).not.toContain("raw diagnostic");
  await click("Refresh computers"); expect(host.textContent).toContain("Office computer");
});
it("keeps keyboard focus inside the dialog and Escape chooses Later", async () => {
  await mount();
  const dialog = host.querySelector('[role="dialog"]');
  if (!(dialog instanceof HTMLElement)) throw new Error("Missing dialog");
  const buttons = [...dialog.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
  const last = buttons[buttons.length - 1]; last?.focus();
  act(() => { last?.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true })); });
  expect(document.activeElement).not.toBe(last);
  act(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  expect(host.textContent).toBe("Closed");
});
