import { beforeEach, expect, it, vi } from "vitest";
import { createMachineStream, readMachineScript, type MachineTransport } from "./onboardingTransport";
const fake = { start: vi.fn(), cancel: vi.fn(), listen: vi.fn(), unlisten: vi.fn() };
const machineStream = createMachineStream(fake);
let deliver: Parameters<MachineTransport["listen"]>[0];
beforeEach(() => {
  vi.clearAllMocks();
  fake.listen.mockImplementation(async callback => { deliver = callback; return fake.unlisten; });
  fake.start.mockResolvedValue(undefined); fake.cancel.mockResolvedValue(undefined);
});
const tick = async () => { await Promise.resolve(); await Promise.resolve(); };
it("subscribes before starting and isolates concurrent run events", async () => {
  const row = vi.fn(); const stream = machineStream(["setup", "studio"], row); await tick();
  const id = fake.start.mock.calls[0][1];
  expect(fake.start).toHaveBeenCalledWith(["machine", "setup", "studio", "--json"], id);
  deliver({ runId: "someone-else", row: { state: "failed" } });
  deliver({ runId: id, row: { id: "node", state: "running" } });
  expect(row).toHaveBeenCalledOnce();
  deliver({ runId: id, row: { transport: "ended", success: true } });
  await stream.done; expect(fake.unlisten).toHaveBeenCalledOnce();
});
it("releases its listener when start fails", async () => {
  fake.start.mockRejectedValueOnce(new Error("Already running"));
  await expect(machineStream(["setup", "studio"], () => {}).done).rejects.toThrow("Already running");
  expect(fake.unlisten).toHaveBeenCalledOnce();
});
it("turns the app's own refusal, which is plain text, into an Error the window can show", async () => {
  fake.start.mockRejectedValueOnce("Unsupported machine task");
  await expect(machineStream(["setup", "studio"], () => {}).done).rejects.toEqual(new Error("Unsupported machine task"));
});
it("cancels by run ID and waits for the terminal event", async () => {
  const stream = machineStream(["invite", "--device", "node-1", "--name", "Studio"], () => {}); await tick();
  const runId = fake.start.mock.calls[0][1];
  await stream.cancel(); expect(fake.cancel).toHaveBeenLastCalledWith(runId);
  deliver({ runId, row: { transport: "ended", success: false, reason: "Stopped" } });
  await expect(stream.done).rejects.toThrow("Stopped");
});
it("reads the preview without using the invitation URL", async () => {
  const preview = readMachineScript("worker", machineStream); await tick();
  const runId = fake.start.mock.calls[0][1];
  expect(fake.start.mock.calls[0][0]).toEqual(["machine", "script", "--account", "worker", "--json"]);
  deliver({ runId, row: { ok: true, script: "# preview with placeholders" } });
  deliver({ runId, row: { transport: "ended", success: true } });
  await expect(preview).resolves.toBe("# preview with placeholders");
});
