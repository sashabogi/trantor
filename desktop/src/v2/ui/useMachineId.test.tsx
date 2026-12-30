// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { beforeEach, expect, it, vi } from "vitest";
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
// The name is kept for the run, so each test starts a run of its own.
beforeEach(() => { vi.resetModules(); });
it("updates mounted avatars when the shared machine identity arrives", async () => {
  const { Avatar } = await import("./Avatar");
  let resolveId: (id: string) => void = () => {};
  const identity = new Promise<string>(resolve => { resolveId = resolve; });
  let calls = 0;
  mockIPC(command => { if (command === "machine_id") { calls++; return identity; } return ""; });
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(<><Avatar name="studio-7:demo" /><Avatar name="MacBook-Other:demo" /></>));
    expect(host.querySelector('[aria-label="studio-7"]')).not.toBeNull();
    await act(async () => resolveId("studio-7"));
    expect(host.querySelector('[aria-label="orchestrator"] [data-brand="Claude"]')).not.toBeNull();
    expect(host.querySelector('[aria-label="MacBook-Other"] [data-brand]')).toBeNull();
    expect(calls).toBe(1);
  } finally { act(() => root.unmount()); clearMocks(); }
});
it("asks again, calmly, while the name is still missing, and tells everyone when it is there", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { useOwnMachineId, ASK_AGAIN_MS } = await import("./useMachineId");
  const { useAgentTalk } = await import("../../features/chat/useAgentTalk");
  let name = "", calls = 0;
  mockIPC((command, args) => {
    if (command === "machine_id") { calls++; return name; }
    if (command === "hub_for_project" || command === "project_hub") return "http://hub.test";
    if (command !== "hub_request") return null;
    // SAFETY: HubClient sends its path in every hub_request.
    const { path } = args as { path: string };
    return { status: 200, body: JSON.stringify(path.startsWith("/events") ? { events: [{ id: 1, ts: 1, type: "message", msgId: 1, by: "studio-7:asher", toSession: "studio-7:trantor", project: "trantor", text: "Off." }] } : { peers: [] }) };
  }, { shouldMockEvents: true });
  function Name() { return <b>{useOwnMachineId() ?? "nobody"}</b>; }
  function Chat() { return <p>{useAgentTalk("trantor", true).messages.map(m => m.text)}</p>; }
  const host = document.createElement("div"), pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  let root = createRoot(host);
  try {
    await act(async () => root.render(<><Name /><Name /><Chat /></>)); await pass(0);
    expect(host.textContent).toBe("nobodynobody"); expect(calls).toBe(1);
    await pass(ASK_AGAIN_MS - 1); expect(calls).toBe(1); await pass(1); expect(calls).toBe(2);
    // Nobody left to tell: nobody asks.
    await act(async () => root.unmount()); await pass(ASK_AGAIN_MS * 3); expect(calls).toBe(2);
    root = createRoot(host); await act(async () => root.render(<><Name /><Name /><Chat /></>)); await pass(0); expect(calls).toBe(3);
    name = "studio-7\n"; await pass(ASK_AGAIN_MS); await pass(0);
    expect(host.textContent).toBe("studio-7studio-7Off."); await pass(ASK_AGAIN_MS * 3); expect(calls).toBe(4);
  } finally { await act(async () => root.unmount()); clearMocks(); vi.useRealTimers(); }
});
