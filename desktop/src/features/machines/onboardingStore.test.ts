import { describe, expect, it, vi } from "vitest";
import { createOnboardingStore } from "./onboardingStore";
import { SETUP_NAMES, readyResult, type Row, type Stream } from "./onboardingTypes";

function fixture() {
  const calls: { args: string[]; row: (row: Row) => void; resolve: () => void; reject: (error: Error) => void; cancel: ReturnType<typeof vi.fn> }[] = [];
  const stream: Stream = (args, row) => {
    let resolve = () => {};
    let reject = (_error: Error) => {};
    const done = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
    const cancel = vi.fn(async () => { reject(new Error("Stopped.")); });
    calls.push({ args, row, resolve, reject, cancel });
    return { done, cancel };
  };
  return { calls, store: createOnboardingStore(stream) };
}
const choice = { device: "node-1", name: "Office computer", projects: ["demo", "notes"], account: "worker" };
const flush = async () => { await Promise.resolve(); await Promise.resolve(); };
const report = { steps: [{ id: "agents", agents: [{ id: "codex", installed: true, signedIn: true }, { id: "kimi", installed: true, signedIn: null }] }] };
async function joined() {
  const fixtureState = fixture();
  const pending = fixtureState.store.invite(choice);
  const invite = fixtureState.calls[0];
  invite.row({ state: "joined", label: "joined-one", ssh: "worker@studio" });
  invite.row({ state: "checked", label: "studio", report }); invite.resolve();
  await flush();
  return { ...fixtureState, pending };
}
async function prepared() {
  const state = await joined();
  for (const id of Object.keys(SETUP_NAMES)) state.calls[1].row({ id, state: "ok" });
  state.calls[1].row({ ok: true, label: "studio", report }); state.calls[1].resolve();
  await state.pending;
  return state;
}
describe("machine onboarding outside the window", () => {
  it("keeps progress after unsubscribing and advances only when the invite process exits", async () => {
    const { store, calls } = fixture();
    const notify = vi.fn(); const unsubscribe = store.subscribe(notify);
    const pending = store.invite(choice);
    expect(calls[0].args).toEqual(["invite", "--device", "node-1", "--name", "Office computer", "--account", "worker"]);
    calls[0].row({ state: "waiting", command: "fixture paste line", expiresAt: 12345 });
    unsubscribe();
    calls[0].row({ state: "joined", label: "joined-one", ssh: "worker@studio" });
    calls[0].row({ state: "checked", label: "studio", report });
    expect(calls).toHaveLength(1);
    calls[0].resolve(); await flush();
    expect(calls[1].args).toEqual(["setup", "studio", "--project", "demo", "--project", "notes"]);
    expect(store.get("node-1")?.command).toBeUndefined();
    calls[1].row({ id: "node", state: "running" });
    expect(store.get("node-1")?.steps[0].state).toBe("running");
    calls[1].row({ ok: false, reason: "Fixture setup failed" }); calls[1].reject(new Error("exit 1"));
    await pending;
    expect(store.get("node-1")?.error).toBe("Fixture setup failed");
    expect(store.get("node-1")?.phase).toBe("setup");
  });
  it("allows only one operation per computer and regenerates an expired invite", async () => {
    const { store, calls } = fixture();
    const first = store.invite(choice); await store.invite(choice);
    expect(calls).toHaveLength(1);
    calls[0].row({ state: "expired" }); calls[0].reject(new Error("expired")); await first;
    expect(store.get("node-1")?.expired).toBe(true);
    const second = store.invite(choice);
    expect(store.get("node-1")?.expired).toBeUndefined();
    await store.cancel(choice.device); await second;
    expect(calls[1].cancel).toHaveBeenCalledOnce();
    expect(store.get("node-1")?.busy).toBe(false);
  });
  it("retries the failed step with the adopted label and retains successful steps", async () => {
    const { store, calls, pending } = await joined();
    calls[1].row({ id: "node", state: "ok" });
    calls[1].row({ id: "herdr", state: "failed", reason: "Not installed" });
    calls[1].row({ ok: false, label: "studio-final" }); calls[1].resolve(); await pending;
    const retry = store.setup(choice.device, "herdr");
    expect(calls[2].args).toEqual(["setup", "studio-final", "--project", "demo", "--project", "notes", "--step", "herdr"]);
    expect(store.get(choice.device)?.steps[0]).toMatchObject({ id: "node", state: "ok" });
    calls[2].row({ id: "herdr", state: "ok" }); calls[2].row({ ok: true, report }); calls[2].resolve(); await retry;
    expect(store.get(choice.device)?.phase).toBe("agents");
  });
  it("refreshes sign-ins through the saved account route", async () => {
    const { store, calls } = await prepared();
    const check = store.check(choice.device);
    expect(calls[2].args).toEqual(["check", "--ssh", "worker@studio", "--project", "demo", "--project", "notes"]);
    calls[2].row({ ok: true, ...report }); calls[2].resolve(); await check;
    expect(store.get(choice.device)?.agents).toEqual(report.steps[0].agents);
    expect(store.get(choice.device)?.phase).toBe("agents");
  });
  it("requires the test's commit and stop receipt before Ready", async () => {
    const { store, calls } = await prepared();
    expect(store.get(choice.device)?.phase).toBe("agents");
    const bad = store.test(choice.device, "demo", "codex");
    calls[2].row({ state: "working" });
    calls[2].row({ ok: true, stopped: false, commit: "a".repeat(40), branch: "seat/machine-test" }); calls[2].resolve(); await bad;
    expect(store.get(choice.device)?.phase).toBe("agents");
    const good = store.test(choice.device, "demo", "codex");
    expect(calls[3].args).toEqual(["test", "studio", "--project", "demo", "--agent", "codex"]);
    calls[3].row({ state: "stopping" });
    expect(store.get(choice.device)?.phase).toBe("test");
    calls[3].row({ ok: true, stopped: true, commit: "b".repeat(40), branch: "seat/machine-test" }); calls[3].resolve(); await good;
    expect(store.get(choice.device)).toMatchObject({ phase: "ready", commit: "b".repeat(40), busy: false });
  });
  it("does not mark Ready when the transport fails after a result", async () => {
    const { store, calls } = await prepared();
    const pending = store.test(choice.device, "notes", "kimi");
    calls[2].row({ ok: true, stopped: true, commit: "b".repeat(40), branch: "seat/test" }); calls[2].reject(new Error("Connection ended")); await pending;
    expect(store.get(choice.device)?.phase).toBe("agents");
    expect(store.get(choice.device)?.error).toBe("Connection ended");
  });
  it("replaces an expired invitation only after cancelling its process", async () => {
    const { store, calls } = fixture();
    const pending = store.invite(choice);
    calls[0].row({ state: "expired" });
    const renewed = store.renew(choice.device); await flush(); await flush();
    expect(calls[0].cancel).toHaveBeenCalledOnce(); expect(calls).toHaveLength(2);
    calls[1].row({ state: "expired" }); calls[1].resolve(); await renewed; await pending;
  });
  it("explains an old CLI's missing final result and keeps the machine unready", async () => {
    const { store, calls, pending } = await joined();
    calls[1].row({ id: "check", state: "ok" }); calls[1].resolve(); await pending;
    expect(store.get(choice.device)?.phase).toBe("setup");
    expect(store.get(choice.device)?.error).toContain("Update the CLI");
  });
  it("removes completed setup state with the saved machine", async () => {
    const { store } = await prepared(); store.forget("studio"); expect(store.snapshot()).toEqual([]);
  });
  it("rejects missing proof or a shared branch", () => {
    for (const row of [{ ok: true }, { ok: true, commit: "bad", stopped: true, branch: "seat/test" }, { ok: true, commit: "a".repeat(40), stopped: true, branch: "main" }]) expect(readyResult(row)).toBe(false);
  });
});
it("hides a cancelling invitation immediately and ignores late invitation output", async () => {
  const { store, calls } = fixture();
  const pending = store.invite(choice);
  calls[0].row({ state: "waiting", command: "old fixture line", expiresAt: Date.now() + 90_000 });
  let finishCancel = () => {};
  calls[0].cancel.mockImplementation(() => new Promise<void>(resolve => { finishCancel = resolve; }));
  const cancellation = store.cancel(choice.device);
  expect(store.get(choice.device)?.command).toBeUndefined();
  calls[0].row({ state: "waiting", command: "late fixture line" });
  calls[0].row({ state: "checked", label: "studio" }); calls[0].reject(new Error("Stopped"));
  await pending;
  expect(store.get(choice.device)?.command).toBeUndefined();
  expect(store.get(choice.device)?.error).toBeUndefined();
  expect(calls).toHaveLength(1);
  finishCancel(); await cancellation;
  const renewed = store.renew(choice.device);
  calls[1].row({ state: "waiting", command: "fresh fixture line" });
  expect(store.get(choice.device)?.cancelled).toBeUndefined();
  expect(store.get(choice.device)?.command).toBe("fresh fixture line");
  calls[1].row({ state: "expired" }); calls[1].resolve(); await renewed;
});
