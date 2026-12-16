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
const draft = vi.fn();
const created = vi.fn();
const capture = {url: "http://localhost:5173", html: "<button>Save</button>", css: {display: "flex"}, source: null, path: "/tmp/shot.png", truncated: false};
beforeEach(() => {
  vi.useFakeTimers(); const mem = new Map<string, string>(); vi.stubGlobal("localStorage", { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => mem.set(k, v) }); calls.length = 0;
  mockIPC((command, args) => {
    if (command === "attachment_info") return { bytes: 100, thumb: "data:image/png;base64,AAAA" };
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
  vi.spyOn(client, "addCard").mockResolvedValue({id: 42, title: "Fix Save", status: "todo", project: "p"});
  draft.mockClear(); created.mockClear();
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); clearMocks(); vi.restoreAllMocks(); vi.useRealTimers(); });
const mount = (page = "pg1") => act(async () => { root.render(<BrowserDesignMode onDraft={draft} onCardCreated={created} client={client} project="p" page={page} url="http://localhost:5173" loading={false} available />); });
const click = (text: string) => act(async () => { const button = [...host.querySelectorAll("button")].find(b => b.textContent === text); if (!button) throw new Error(`Missing ${text}`); button.click(); });
it("captures into a draft without sending or a seat picker", async () => {
  await mount();
  expect(host.querySelector("select")).toBeNull();
  await click("Design Mode");
  expect(loadDesignSettings("p").enabled).toBe(true);
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  expect(host.querySelector('img[alt="Captured element"]')).toBeTruthy();
  await click("Send to chat");
  expect(draft).toHaveBeenCalledWith(capture, "");
  expect(client.send).not.toHaveBeenCalled();
  expect(host.textContent).toContain("Added to chat draft");
});
it("retains a capture after card failure and reports the successful card", async () => {
  await mount(); await click("Design Mode");
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  await act(async () => {
    const field = host.querySelector("textarea")!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, "Fix Save");
    field.dispatchEvent(new Event("input", {bubbles: true}));
  });
  vi.mocked(client.addCard).mockRejectedValueOnce(new Error("offline"));
  await click("Make a card"); expect(host.textContent).toContain("Card not created");
  await click("Make a card"); expect(created).toHaveBeenCalledWith(42, "Fix Save");
  expect(client.send).not.toHaveBeenCalled();
});
it("stops the old page picker when switching pages and when toggled off", async () => {
  await mount(); await click("Design Mode"); await mount("pg2");
  expect(calls).toContainEqual({project: "p", page: "pg1", action: "stop"});
  expect(calls).toContainEqual({project: "p", page: "pg2", action: "start"});
  await click("Design Mode");
  expect(calls).toContainEqual({project: "p", page: "pg2", action: "stop"});
});
