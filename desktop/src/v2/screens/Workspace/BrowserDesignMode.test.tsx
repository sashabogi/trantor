// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { HubClient } from "../../../shared/api/client";
import { BrowserDesignMode } from "./BrowserDesignMode";
import { loadDesignSettings } from "./browserDesign";

// SAFETY: React reads this optional test-environment flag on the global object.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root, host: HTMLDivElement, client: HubClient;
const calls: unknown[] = [];
const capture = {url: "http://localhost:5173", html: "<button>Save</button>", css: {display: "flex"}, source: null, path: "/tmp/shot.png", truncated: false};
beforeEach(() => {
  vi.useFakeTimers(); localStorage.clear(); calls.length = 0;
  mockIPC((command, args) => {
    if (command === "machine_id") return "test-host";
    if (command === "browser_design_mode") {
      calls.push(args);
      // SAFETY: this mock receives only BrowserDesignMode’s typed command payload.
      const payload = args as { action: string };
      return payload.action === "capture" ? capture : null;
    }
    return null;
  });
  client = new HubClient("http://hub.test");
  vi.spyOn(client, "peers").mockResolvedValue([{session: "test-host:p", project: "p"}, {session: "codex-1:p", project: "p"}, {session: "other:q", project: "q"}]);
  vi.spyOn(client, "send").mockResolvedValue({ok: true, id: 1});
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); clearMocks(); vi.restoreAllMocks(); vi.useRealTimers(); });
const mount = (page = "pg1") => act(async () => { root.render(<BrowserDesignMode client={client} project="p" page={page} url="http://localhost:5173" loading={false} available />); });
const click = (text: string) => act(async () => { const button = [...host.querySelectorAll("button")].find(b => b.textContent === text); if (!button) throw new Error(`Missing ${text}`); button.click(); });
it("persists settings, captures, retains failures for retry and sends to the selected project peer", async () => {
  await mount();
  expect(host.querySelector('option[value="other:q"]')).toBeNull();
  await act(async () => {
    const select = host.querySelector("select")!; select.value = "codex-1:p"; select.dispatchEvent(new Event("change", {bubbles: true}));
  });
  await click("Design Mode");
  expect(loadDesignSettings("p")).toEqual({enabled: true, recipient: "codex-1:p"});
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  expect(host.textContent).toContain("Source: none");
  vi.mocked(client.send).mockRejectedValueOnce(new Error("offline"));
  await click("Send to agent"); expect(host.textContent).toContain("Capture not sent");
  await click("Send to agent"); expect(host.textContent).toContain("Capture sent");
  expect(client.send).toHaveBeenLastCalledWith("codex-1:p", expect.stringContaining("/tmp/shot.png Browser Design Mode"), "p");
});
it("stops the old page picker when switching pages and when toggled off", async () => {
  await mount(); await click("Design Mode"); await mount("pg2");
  expect(calls).toContainEqual({project: "p", page: "pg1", action: "stop"});
  expect(calls).toContainEqual({project: "p", page: "pg2", action: "start"});
  await click("Design Mode");
  expect(calls).toContainEqual({project: "p", page: "pg2", action: "stop"});
});
