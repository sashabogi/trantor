// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mockIPC, clearMocks } from "@tauri-apps/api/mocks";
import { ProjectPermissions } from "./ProjectPermissions";

// SAFETY: React reads its test flag from globalThis.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement;
let root: Root;
beforeEach(() => { host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(async () => { await act(async () => root.unmount()); host.remove(); clearMocks(); });
const click = async (label: string) => act(async () => {
  const button = [...host.querySelectorAll("button")].find(b => b.textContent === label);
  if (!button) throw new Error(`Missing button: ${label}`);
  button.click();
});
const mount = async (project: string, write: (dial: string, value: string) => Promise<boolean>) => act(async () => {
  root.render(<ProjectPermissions key={project} project={project} value="bypass" busy={false} onWrite={write} />);
});

it("does not change existing permissions on mount; saves the choice and hands off on restart", async () => {
  const calls: string[] = [];
  mockIPC((cmd, args) => {
    calls.push(cmd);
    if (cmd === "handoff_now") expect(args).toEqual({ project: "running", reason: "clicked" });
    return cmd === "orchestrator_status" ? "idle" : "ok";
  });
  const write = vi.fn(async () => true);
  await mount("running", write);
  expect(write).not.toHaveBeenCalled();
  expect(host.textContent).not.toContain("Restart it now");
  await click("Ask before acting");
  expect(write).toHaveBeenCalledWith("harness", "prompt");
  expect(host.querySelector('[role="status"]')?.textContent).toBe("Permissions saved for running.");
  expect(host.textContent).toContain("It takes the new one when it next starts.");
  expect(calls).not.toContain("handoff_now");
  await click("Restart it now");
  expect(calls.filter(c => c === "handoff_now")).toHaveLength(1);
  expect(host.textContent).not.toContain("Restart it now");
});

it.each(["none", "unknown"])("does not offer a restart for status %s", async status => {
  mockIPC(() => status);
  await mount(status, async () => true);
  await click("Ask before acting");
  expect(host.textContent).not.toContain("Restart it now");
});

it("does not offer restart when saving failed", async () => {
  mockIPC(() => "working");
  await mount("failed-save", async () => false);
  await click("Ask before acting");
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("Permissions could not be saved");
  expect(host.querySelector('[role="status"]')).toBeNull();
  expect(host.textContent).not.toContain("Restart it now");
});

it("keeps a failed handoff visible and isolates the offer by project", async () => {
  mockIPC(cmd => cmd === "orchestrator_status" ? "working" : Promise.reject(new Error("handoff refused")));
  await mount("retry-handoff", async () => true);
  await click("Ask before acting");
  await click("Restart it now");
  expect(host.textContent).toContain("handoff refused");
  expect(host.textContent).toContain("Restart it now");
  await mount("another-project", async () => true);
  expect(host.textContent).not.toContain("Restart it now");
  await mount("retry-handoff", async () => true);
  expect(host.textContent).toContain("Restart it now");
});
