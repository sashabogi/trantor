// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { MachineLogin } from "./MachineLogin";
import { createMachineLogins, type MachineLogins } from "../../../features/machines/loginStore";
import type { LoginTerminal } from "../../../features/machines/loginTerminal";
let host: HTMLDivElement;
let root: Root | undefined;
let store: MachineLogins;
afterEach(async () => {
  if (root) act(() => root?.unmount()); root = undefined; host?.remove();
  await store?.cancel("dialog-fixture", "codex"); vi.useRealTimers(); vi.unstubAllGlobals();
});
function setup() {
  vi.useFakeTimers(); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  let signed = false;
  const stop = vi.fn(async () => {}), dispose = vi.fn(), close = vi.fn();
  const open = vi.fn(async () => ({ sub: 7, leave: () => {}, stop }));
  store = createMachineLogins({ open, check: async () => signed });
  const terminal: LoginTerminal = async () => dispose;
  const mount = () => act(async () => root!.render(<MachineLogin machine="dialog-fixture" name="Fixture" agent="codex" onClose={close} store={store} terminal={terminal} />));
  return { stop, dispose, close, open, mount, signed: () => { signed = true; } };
}
it("closing the dialog disposes the display without detaching the login", async () => {
  const w = setup(); await w.mount(); expect(w.open).toHaveBeenCalledOnce();
  const button = [...host.querySelectorAll("button")].find(row => row.textContent === "Close");
  expect(button).toBeTruthy(); await act(async () => button!.click());
  expect(w.close).toHaveBeenCalledOnce(); act(() => root!.unmount()); root = undefined;
  expect(w.dispose).toHaveBeenCalledOnce(); expect(w.stop).not.toHaveBeenCalled();
  expect(store.get("dialog-fixture", "codex")?.state).toBe("waiting");
});
it("closes automatically once the machine confirms sign-in", async () => {
  const w = setup(); await w.mount(); w.signed();
  await act(async () => vi.advanceTimersByTimeAsync(3000));
  expect(w.close).toHaveBeenCalledOnce(); expect(w.stop).toHaveBeenCalledOnce();
  expect(host.textContent).not.toContain("Close terminal and check");
});
it("signing in again does not close from the previous success", async () => {
  const w = setup(); await w.mount(); w.signed();
  await act(async () => vi.advanceTimersByTimeAsync(3000));
  expect(w.close).toHaveBeenCalledOnce();
  act(() => root!.unmount()); root = createRoot(host);
  await w.mount();
  expect(w.open).toHaveBeenCalledTimes(2);
  await act(async () => vi.advanceTimersByTimeAsync(9000));
  expect(w.close).toHaveBeenCalledOnce();
  expect(w.stop).toHaveBeenCalledOnce();
  expect(store.get("dialog-fixture", "codex")?.state).toBe("waiting");
});
