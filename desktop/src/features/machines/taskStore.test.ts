import { describe, expect, it } from "vitest";
import type { Row, Stream } from "./onboardingTypes";
import { createMachineTasks } from "./taskStore";

function fixture() {
  const calls: { args: string[]; row: (row: Row) => void; resolve: () => void; reject: (error: Error) => void }[] = [];
  const stream: Stream = (args, row) => {
    let resolve = () => {};
    let reject = (_error: Error) => {};
    const done = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
    calls.push({ args, row, resolve, reject });
    return { done, cancel: async () => {} };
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
