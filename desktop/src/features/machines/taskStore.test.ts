import { describe, expect, it, vi } from "vitest";
import type { Row, Stream } from "./onboardingTypes";
import { createMachineTasks } from "./taskStore";

function fixture() {
  const calls: { args: string[]; row: (row: Row) => void; resolve: () => void; reject: (error: Error) => void; cancel: ReturnType<typeof vi.fn> }[] = [];
  const stream: Stream = (args, row) => {
    let resolve = () => {};
    let reject = (_error: Error) => {};
    const done = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
    const cancel = vi.fn(async () => {});
    calls.push({ args, row, resolve, reject, cancel });
    return { done, cancel };
  };
  return { calls, tasks: createMachineTasks(stream) };
}

describe("one task per machine", () => {
  it("runs machines side by side but never two on one", async () => {
    const { calls, tasks } = fixture();
    void tasks.add("a", ["demo"]); void tasks.update("a"); void tasks.update("b");
    expect(calls.map(call => call.args)).toEqual([["add-projects", "a", "--project", "demo"], ["update", "b"]]);
  });
  it("marks a project the last row lists as failed, even without a row of its own", async () => {
    const { calls, tasks } = fixture();
    const done = tasks.add("a", ["demo", "notes"]);
    calls[0].row({ id: "projects", project: "demo", state: "ok", at: 1, of: 2 });
    calls[0].row({ ok: false, label: "a", failed: ["notes"], reason: "The disk is full." });
    calls[0].resolve(); await done;
    expect(tasks.get("a")?.copies).toEqual([{ project: "demo", state: "ok" }, { project: "notes", state: "failed", reason: "The disk is full." }]);
  });
  it("never leaves a project waiting when the stream ends without a result", async () => {
    const { calls, tasks } = fixture();
    const done = tasks.add("a", ["demo"]);
    calls[0].resolve(); await done;
    expect(tasks.get("a")?.busy).toBe(false);
    expect(tasks.get("a")?.copies[0]).toMatchObject({ state: "failed", reason: "Trantor did not confirm the result. Update the CLI, then try again." });
  });
  it("says why a later step failed", async () => {
    const { calls, tasks } = fixture();
    const done = tasks.add("a", ["demo"]);
    calls[0].row({ id: "projects", project: "demo", state: "ok", at: 1, of: 1 });
    calls[0].row({ id: "enroll", state: "failed", reason: "The owner did not authorize this account." });
    calls[0].row({ ok: false, label: "a", failed: [] });
    calls[0].reject(new Error("The task did not finish.")); await done;
    expect(tasks.get("a")?.error).toBe("The owner did not authorize this account.");
    expect(tasks.get("a")?.copies[0].state).toBe("ok");
  });
  it("forgets a removed machine once nothing is running on it", async () => {
    const { calls, tasks } = fixture();
    const done = tasks.update("a");
    tasks.forget("a"); expect(tasks.get("a")).toBeDefined();
    calls[0].row({ ok: true }); calls[0].resolve(); await done;
    tasks.forget("a"); expect(tasks.get("a")).toBeUndefined();
  });
});

describe("each run shows its own error", () => {
  async function failedCopy() {
    const state = fixture();
    const done = state.tasks.add("a", ["shop"]);
    state.calls[0].row({ id: "projects", project: "shop", state: "failed", at: 1, of: 1, reason: "the disk is full" });
    state.calls[0].row({ ok: false, label: "a", failed: ["shop"] });
    state.calls[0].resolve(); await done;
    return state;
  }
  it("says a lost connection on a later update although an old copy failed", async () => {
    const { calls, tasks } = await failedCopy();
    const done = tasks.update("a");
    calls[1].reject(new Error("The connection was lost.")); await done;
    expect(tasks.get("a")?.error).toBe("The connection was lost.");
  });
  it("says a lost connection on a later setup although an old copy failed", async () => {
    const { calls, tasks } = await failedCopy();
    const done = tasks.setup("a", []);
    calls[1].reject(new Error("The connection was lost.")); await done;
    expect(tasks.get("a")?.error).toBe("The connection was lost.");
  });
  it("says a lost connection after the copies of this run arrived", async () => {
    const { calls, tasks } = await failedCopy();
    const done = tasks.add("a", ["notes"]);
    calls[1].row({ id: "projects", project: "notes", state: "ok", at: 1, of: 1 });
    calls[1].reject(new Error("The connection was lost.")); await done;
    expect(tasks.get("a")?.error).toBe("The connection was lost.");
  });
});

describe("copied is not done when a later step fails", () => {
  const enroll = "The owner did not authorize this account.";
  async function enrollFails(queue: boolean) {
    const state = fixture();
    const first = state.tasks.add("a", ["shop"]);
    if (queue) void state.tasks.add("a", ["notes"]);
    state.calls[0].row({ id: "projects", project: "shop", state: "ok", at: 1, of: 1 });
    state.calls[0].row({ id: "enroll", state: "failed", reason: enroll });
    state.calls[0].row({ ok: false, label: "a", failed: [] });
    state.calls[0].reject(new Error("The task did not finish."));
    return { ...state, first };
  }
  const succeed = (call: ReturnType<typeof fixture>["calls"][number], project: string) => {
    call.row({ id: "projects", project, state: "ok", at: 1, of: 1 });
    call.row({ ok: true, label: "a", failed: [] });
    call.resolve();
  };
  it("keeps the failure when the queued copy starts and succeeds", async () => {
    const { calls, tasks, first } = await enrollFails(true);
    await Promise.resolve(); await Promise.resolve();
    expect(tasks.get("a")?.busy).toBe(true);
    expect(tasks.get("a")?.unfinished).toEqual({ reason: enroll, projects: ["shop"] });
    succeed(calls[1], "notes"); await first;
    expect(tasks.get("a")?.busy).toBe(false);
    expect(tasks.get("a")?.unfinished).toEqual({ reason: enroll, projects: ["shop"] });
  });
  it("keeps it through a later add and update, until setup is finished", async () => {
    const { calls, tasks, first } = await enrollFails(false); await first;
    const add = tasks.add("a", ["notes"]); succeed(calls[1], "notes"); await add;
    const update = tasks.update("a"); calls[2].row({ ok: true, label: "a" }); calls[2].resolve(); await update;
    expect(tasks.get("a")?.unfinished?.reason).toBe(enroll);
    const failed = tasks.setup("a", ["shop"]);
    calls[3].row({ id: "services", state: "failed", reason: "The service did not start." });
    calls[3].row({ ok: false, label: "a" }); calls[3].resolve(); await failed;
    expect(tasks.get("a")?.unfinished).toEqual({ reason: "The service did not start.", projects: ["shop"] });
    const setup = tasks.setup("a", ["shop"]); calls[4].row({ ok: true, label: "a" }); calls[4].resolve(); await setup;
    expect(tasks.get("a")?.unfinished).toBeUndefined();
  });
  it("is not done either when the connection drops after the copies", async () => {
    const { calls, tasks } = fixture();
    const done = tasks.add("a", ["shop"]);
    calls[0].row({ id: "projects", project: "shop", state: "ok", at: 1, of: 1 });
    calls[0].reject(new Error("The connection was lost.")); await done;
    expect(tasks.get("a")?.unfinished).toEqual({ reason: "The connection was lost.", projects: ["shop"] });
  });
  it("is done when only a copy failed and every later step passed", async () => {
    const { calls, tasks } = fixture();
    const done = tasks.add("a", ["shop", "notes"]);
    calls[0].row({ id: "projects", project: "shop", state: "ok", at: 1, of: 2 });
    calls[0].row({ id: "projects", project: "notes", state: "failed", at: 2, of: 2, reason: "disk" });
    calls[0].row({ id: "check", state: "ok" });
    calls[0].row({ ok: false, label: "a", failed: ["notes"] });
    calls[0].reject(new Error("The task did not finish.")); await done;
    expect(tasks.get("a")?.unfinished).toBeUndefined();
  });
});

describe("a skipped copy", () => {
  async function skipped(reason: string) {
    const { calls, tasks } = fixture();
    const done = tasks.add("a", ["shop"]);
    calls[0].row({ id: "projects", project: "shop", state: "skipped", at: 1, of: 1, reason });
    calls[0].row({ ok: true, label: "a", failed: [] });
    calls[0].resolve(); await done;
    return tasks.get("a")?.copies[0];
  }
  it("is a success when the project is on the machine already", async () => {
    expect(await skipped("already on the machine")).toEqual({ project: "shop", state: "present" });
  });
  it("keeps any other reason", async () => {
    expect(await skipped("has no commit yet")).toEqual({ project: "shop", state: "skipped", reason: "has no commit yet" });
  });
});

describe("add-projects refused before any copy", () => {
  const reason = "Update Trantor on that machine first, then add projects.";
  it("keeps the reason once, with no failed copy and nothing left in the queue", async () => {
    const { calls, tasks } = fixture();
    const done = tasks.add("a", ["shop", "notes"]);
    void tasks.add("a", ["website"]);
    calls[0].row({ ok: false, reason });
    calls[0].reject(new Error("The task did not finish.")); await done;
    expect(tasks.get("a")).toMatchObject({ busy: false, refused: reason, copies: [] });
    expect(tasks.get("a")?.error).toBeUndefined();
    expect(tasks.get("a")?.unfinished).toBeUndefined();
    expect(calls).toHaveLength(1);
  });
});

describe("stopping", () => {
  const ended = () => new Error("Stopped. You can try again when you are ready.");
  it("stops copying, empties the queue and keeps what was copied", async () => {
    const { calls, tasks } = fixture();
    const done = tasks.add("a", ["shop", "notes"]);
    void tasks.add("a", ["website"]);
    calls[0].row({ id: "projects", project: "shop", state: "ok", at: 1, of: 2 });
    calls[0].row({ id: "projects", project: "notes", state: "running", at: 2, of: 2 });
    await tasks.stop("a");
    expect(calls[0].cancel).toHaveBeenCalledOnce();
    expect(tasks.get("a")?.stopping).toBe(true);
    void tasks.add("a", ["price-list"]);
    calls[0].reject(ended()); await done;
    expect(calls).toHaveLength(1);
    expect(tasks.get("a")?.copies.map(copy => `${copy.project} ${copy.state}`)).toEqual(["shop ok", "notes stopped", "website stopped"]);
    expect(tasks.get("a")).toMatchObject({ busy: false, stopping: false, stopped: true, unfinished: { reason: "", projects: ["shop"] } });
    expect(tasks.get("a")?.error).toBeUndefined();
  });
  it("stops a run that had not started yet", async () => {
    const { calls, tasks } = fixture();
    const done = tasks.add("a", ["shop"]);
    await tasks.stop("a"); calls[0].resolve(); await done;
    expect(tasks.get("a")?.copies[0].state).toBe("stopped");
    expect(tasks.get("a")?.error).toBeUndefined();
  });
  it("leaves a stopped setup unfinished and an update only stopped", async () => {
    const { calls, tasks } = fixture();
    const setup = tasks.setup("a", []); await tasks.stop("a"); calls[0].reject(ended()); await setup;
    expect(tasks.get("a")?.unfinished).toEqual({ reason: "", projects: [] });
    const update = tasks.update("b"); await tasks.stop("b"); calls[1].reject(ended()); await update;
    expect(tasks.get("b")).toMatchObject({ stopped: true, busy: false });
    expect(tasks.get("b")?.unfinished).toBeUndefined();
  });
  it("says it could not stop and keeps going", async () => {
    const { calls, tasks } = fixture();
    const done = tasks.update("a");
    calls[0].cancel.mockRejectedValueOnce(new Error("no"));
    await tasks.stop("a");
    expect(tasks.get("a")).toMatchObject({ busy: true, stopping: false, stopError: "Could not stop the task. Keep Trantor open and wait for it to finish." });
    calls[0].row({ ok: true }); calls[0].resolve(); await done;
    expect(tasks.get("a")?.stopped).toBeFalsy();
    expect(tasks.get("a")?.stopError).toBeUndefined();
    expect(tasks.get("a")?.error).toBeUndefined();
  });
});
it("shows a missing Git failure once and drops the waiting copy rows", async () => {
  const { calls, tasks } = fixture();
  const done = tasks.add("a", ["one", "two"]);
  calls[0].row({ id: "git", state: "failed", reason: "Git is missing on this Mac." });
  calls[0].row({ ok: false, failed: [] });
  calls[0].resolve(); await done;
  expect(tasks.get("a")?.copies).toEqual([]);
  expect(tasks.get("a")?.refused).toBe("Git is missing on this Mac.");
});
