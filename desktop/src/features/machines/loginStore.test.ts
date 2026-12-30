import { afterEach, expect, it, vi } from "vitest";
import { createMachineLogins, HERE, type LoginTransport } from "./loginStore";
afterEach(() => vi.useRealTimers());
function fixture() {
  vi.useFakeTimers();
  let signedIn = false;
  let exit: (code: number | null) => void = () => {};
  const stop = vi.fn(async () => {}), leave = vi.fn();
  const transport: LoginTransport = {
    open: vi.fn(async (_machine, _agent, bytes, ended) => { exit = ended; bytes(new TextEncoder().encode("Browser approved. Waiting for confirmation.\n")); return { sub: 7, leave, stop }; }),
    check: vi.fn(async () => signedIn),
  };
  return { store: createMachineLogins(transport), transport, stop, leave, exit: (code: number | null) => exit(code), signed: () => { signedIn = true; } };
}
it("keeps all three logins alive after the view closes and confirms six seconds later", async () => {
  for (const agent of ["claude", "codex", "kimi"] as const) {
    const w = fixture();
    const unsubscribe = w.store.subscribe(() => {});
    await w.store.start("fixture", agent);
    unsubscribe(); // The dialog closes, not the login.
    await vi.advanceTimersByTimeAsync(5999);
    expect(w.stop).not.toHaveBeenCalled();
    expect(w.store.get("fixture", agent)?.state).toBe("waiting");
    w.signed(); await vi.advanceTimersByTimeAsync(3001);
    expect(w.store.get("fixture", agent)?.state).toBe("signed-in");
    expect(w.stop).toHaveBeenCalledOnce();
  }
});
it("signing in again waits for the command instead of the old sign-in", async () => {
  const w = fixture(); w.signed();
  await w.store.start("fixture", "codex");
  await vi.advanceTimersByTimeAsync(30_000);
  expect(w.stop).not.toHaveBeenCalled();
  expect(w.store.get("fixture", "codex")?.state).toBe("waiting");
  w.exit(0); await vi.advanceTimersByTimeAsync(1);
  expect(w.store.get("fixture", "codex")?.state).toBe("signed-in");
});
it("hands the command's own result to the check, and says why this Mac could not open it", async () => {
  const w = fixture(); await w.store.start(HERE, "claude"); w.exit(0); await vi.advanceTimersByTimeAsync(1);
  expect(vi.mocked(w.transport.check).mock.calls.map(call => call[2])).toEqual([undefined, 0]);
  vi.mocked(w.transport.open).mockRejectedValue("trantor CLI 0.1.0 is older than this app needs");
  await w.store.start(HERE, "codex"); expect(w.store.get(HERE, "codex")?.error).toContain("older than this app needs");
  await w.store.start("fixture", "codex"); expect(w.store.get("fixture", "codex")?.error).toContain("Check the machine's connection");
});
it("shows a failed command and supports retry", async () => {
  const w = fixture(); await w.store.start("fixture", "codex");
  w.exit(3); await vi.advanceTimersByTimeAsync(1);
  expect(w.store.get("fixture", "codex")).toMatchObject({ state: "failed", error: expect.stringContaining("code 3") });
  await w.store.start("fixture", "codex");
  expect(w.transport.open).toHaveBeenCalledTimes(2);
});
it("ends a login that never confirms after ten minutes", async () => {
  const w = fixture(); await w.store.start("fixture", "kimi");
  await vi.advanceTimersByTimeAsync(600_000);
  expect(w.stop).toHaveBeenCalledOnce();
  expect(w.store.get("fixture", "kimi")).toMatchObject({ state: "failed", error: expect.stringContaining("ten minutes") });
  expect(vi.getTimerCount()).toBe(0);
});
it("Cancel stops the owned terminal and ignores a late check", async () => {
  const w = fixture(); await w.store.start("fixture", "claude");
  await w.store.cancel("fixture", "claude"); w.signed();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(w.stop).toHaveBeenCalledOnce();
  expect(w.store.get("fixture", "claude")?.state).toBe("cancelled");
});
it.each([["here", HERE], ["on another machine", "fixture"]])("a command that ended %s has nothing left to stop: only the listener goes", async (_, machine) => {
  for (const [code, state] of [[0, "signed-in"], [1, "failed"]] as const) {
    const w = fixture(); w.stop.mockRejectedValue("unknown terminal subscription 7"); vi.mocked(w.transport.check).mockImplementation(async (_machine, _agent, ended) => ended === 0);
    await w.store.start(machine, "claude"); w.exit(code); await vi.advanceTimersByTimeAsync(1);
    expect(w.store.get(machine, "claude")?.state).toBe(state); expect(w.store.get(machine, "claude")?.error ?? "").not.toContain("could not be stopped");
    expect(w.stop).not.toHaveBeenCalled(); expect(w.leave).toHaveBeenCalledOnce();
  }
});
it("says when a cancelled sign-in could not be stopped, unless it ended meanwhile", async () => {
  const w = fixture(); w.stop.mockRejectedValue("did not exit after detach");
  await w.store.start("fixture", "claude"); await w.store.cancel("fixture", "claude");
  expect(w.stop).toHaveBeenCalledOnce(); expect(w.store.get("fixture", "claude")).toMatchObject({ state: "failed", error: expect.stringContaining("could not be stopped") });
  w.stop.mockImplementation(async () => { w.exit(null); throw new Error("did not exit after detach"); });
  await w.store.start("fixture", "claude"); await w.store.cancel("fixture", "claude");
  expect(w.store.get("fixture", "claude")).toMatchObject({ state: "cancelled", error: undefined });
});
it("a real fake login writes its credentials six seconds after its view closes", async () => {
  vi.useRealTimers();
  const { spawn } = await import("node:child_process");
  const { mkdtempSync, mkdirSync, existsSync, rmSync } = await import("node:fs");
  const { join } = await import("node:path");
  const root = new URL("../../../../.agent-bus-out/", import.meta.url).pathname;
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, "login-"));
  const credentials = join(dir, "credentials.json");
  let stopped = false;
  let stop: (() => Promise<void>) | undefined;
  const store = createMachineLogins({
    check: async () => existsSync(credentials),
    open: async (_machine, _agent, bytes, ended) => {
      const child = spawn(process.execPath, ["-e", "console.log('Browser step complete'); setTimeout(() => require('node:fs').writeFileSync(process.argv[1], '{}'), 6000)", credentials], { stdio: ["ignore", "pipe", "pipe"] });
      const exited = new Promise<void>(resolve => child.once("exit", code => { ended(code); resolve(); }));
      child.stdout.on("data", data => bytes(data));
      child.stderr.on("data", data => bytes(data));
      stop = async () => { if (child.exitCode === null) child.kill(); await exited; stopped = true; };
      return { sub: 9, leave: () => {}, stop };
    },
  });
  try {
    const view = store.subscribe(() => {});
    await store.start("fixture-real", "codex");
    view();
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => { unsubscribe(); reject(new Error("login did not finish")); }, 12000);
      const unsubscribe = store.subscribe(() => {
        if (store.get("fixture-real", "codex")?.state === "signed-in") { clearTimeout(timeout); unsubscribe(); resolve(); }
      });
    });
    expect(existsSync(credentials)).toBe(true);
    await stop?.(); expect(stopped).toBe(true);
  } finally { await store.cancel("fixture-real", "codex"); await stop?.(); rmSync(dir, { recursive: true, force: true }); }
}, 15000);
