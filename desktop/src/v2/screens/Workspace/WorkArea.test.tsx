// @vitest-environment happy-dom
// #13938 drill leg: a remote seat's Changes tab reads its real worktree over ssh — the shared
// remote view in place of the old NotWired line — and ssh down shows unreachable, never clean.
// Fakes: the Tauri IPC boundary only (machine_ssh, remote_seat_snapshot, remote_file_patch).
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { HubClient } from "../../../shared/api/client";
import type { RemoteSeatSnapshot } from "../../../features/code/remoteSeatApi";
import type { SeatView } from "./seatModel";
import { WorkArea, type WorkTab } from "./WorkArea";

// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const REMOTE_SEAT: SeatView = {
  key: "codex-8:trantor", session: "codex-8:trantor", agent: "codex-8", label: "codex-8", brand: "codex",
  machine: "remotehost", presence: "working", words: "working", isOrchestrator: false,
  target: { key: "codex-8:trantor", session: "codex-8:trantor", agent: "codex-8", label: "codex-8", brand: "codex", online: true, isOrchestrator: false, machine: "remotehost" },
};
const LOCAL_SEAT: SeatView = { ...REMOTE_SEAT, machine: undefined, target: { ...REMOTE_SEAT.target, machine: undefined } };
const DIFF = { diff: null, error: null };

const snapshot: RemoteSeatSnapshot = {
  machine: "remotehost", branch: "seat/codex-8", upstream: null, ahead: 1, behind: null, base: "abc1234",
  status: [{ path: "bin/cli.mjs", x: " ", y: "M" }, { path: "lib/new.mjs", x: "?", y: "?" }],
  counts: [{ path: "bin/cli.mjs", plus: 2, minus: 1 }],
  committed: [{ path: "bin/cli.mjs", plus: 2, minus: 1 }], log: [],
};

let commands: string[];
let ssh: string | null;
let failure: string | null;
let host: HTMLDivElement;
let root: Root;
const flush = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 25)); });

beforeEach(() => {
  commands = []; ssh = "remotehost"; failure = null;
  const mem = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, v); },
    removeItem: (k: string) => { mem.delete(k); }, clear: () => mem.clear(), key: () => null, length: 0,
  });
  mockIPC((command, payload) => {
    commands.push(command);
    if (command === "machine_ssh") return ssh;
    if (command === "remote_seat_snapshot") { if (failure) throw new Error(failure); return JSON.stringify(snapshot); }
    if (command === "remote_file_patch") {
      // SAFETY: mockIPC types payload as unknown; remote_file_patch is invoked with named args.
      const path = ((payload ?? {}) as { path?: string }).path ?? "bin/cli.mjs";
      return JSON.stringify({ patch: `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+remote change\n`, truncated: false });
    }
    if (command === "remote_file_body") return JSON.stringify({ text: "remote body\n", bytes: 12, truncated: false });
    return null;
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); clearMocks(); vi.unstubAllGlobals(); });

const mount = async (seat: SeatView, tab: WorkTab = "changes") => {
  // The client only feeds Approval/SeatMessage, both off with showActions false.
  const idleClient = new HubClient("http://hub.test");
  await act(async () => {
    root.render(<WorkArea client={idleClient} project="trantor" seat={seat} holds={[]} diff={DIFF} tab={tab}
      messageRef={{ current: null }} onDecided={() => {}} showActions={false}
      onBrowserLoading={() => {}} browserMax={false} onBrowserMax={() => {}} />);
  });
  await flush();
};

describe("the Changes tab of a seat on another machine", () => {
  it("reads its real worktree over ssh and shows the diff with the shared renderer", async () => {
    await mount(REMOTE_SEAT);
    expect(host.textContent).toContain("codex-8's worktree on remotehost, read only");
    expect(host.querySelector('[data-diff-scroll]')?.textContent).toContain("remote change");
    expect(commands).toContain("machine_ssh");
    expect(commands).toContain("remote_seat_snapshot");
    expect(commands).toContain("remote_file_patch");
    // Read-only over the remote bridge: no local git or editor commands mount for a remote seat.
    expect(commands.some(c => /^(git_|file_|seat_diff)/.test(c))).toBe(false);
    expect(host.textContent).not.toContain("not readable from here");
  });

  it("says unreachable when ssh is down, never clean", async () => {
    failure = "unreachable: SSH connection refused";
    await mount(REMOTE_SEAT);
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("unreachable: SSH connection refused");
    expect(host.textContent).not.toContain("No changed files");
  });

  it("keeps local seats on the local diff view, no ssh involved", async () => {
    await mount(LOCAL_SEAT);
    await flush();
    expect(host.textContent).toContain("Reading codex-8's changes");
    expect(commands.some(c => c === "machine_ssh" || c.startsWith("remote_"))).toBe(false);
  });
});
