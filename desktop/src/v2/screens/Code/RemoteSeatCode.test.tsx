// @vitest-environment happy-dom
// #14493: the remote review document with the native SSH boundary mocked. #14619: it is a Workspace
// document now; the Workspace tests cover the intent that opens it.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import type { RemoteSeatSnapshot } from "../../../features/code/remoteSeatApi";
import { takeOpenIntent } from "../../shell/openIntent";
import { SeatBar } from "../Workspace/SeatBar";
import type { SeatView } from "../Workspace/seatModel";
import type { Crew } from "../Workspace/useCrew";
import { RemoteSeatCode } from "./RemoteSeatCode";

// SAFETY: React's test-only act flag is not part of the standard globalThis type.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const argsFor = (path?: string) => {
  const args = { project: "trantor", agent: "codex-8", machine: "remotehost" };
  return path ? { ...args, path } : args;
};
const noAction = async () => {};
const crew: Crew = { available: [], busy: false, notice: null, start: noAction, stop: noAction, stopHelper: noAction, swap: noAction, dismiss: () => {} };
const seat: SeatView = {
  key: "codex-8:trantor", session: "codex-8:trantor", agent: "codex-8", label: "codex-8", brand: "codex", machine: "remotehost",
  presence: "working", words: "working", isOrchestrator: false,
  target: { key: "codex-8:trantor", session: "codex-8:trantor", agent: "codex-8", label: "codex-8", brand: "codex", online: true, isOrchestrator: false, machine: "remotehost" },
};
let snapshot: RemoteSeatSnapshot;
let commands: { command: string; args: { path?: string; machine?: string; agent?: string; scope?: string } }[];
let failure: string | null;
let ssh: string | null;
let bodyFailure: boolean;
let patchFailure: boolean;
let bodyText: string;
let truncated: boolean;
let delayedBody: Promise<string> | null;
let host: HTMLDivElement;
let root: Root;
const flush = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 25)); });
const button = (label: string) => [...host.querySelectorAll("button")].find(b => b.textContent?.trim() === label);
const click = async (label: string) => { const b = button(label); expect(b).toBeDefined(); await act(async () => b?.click()); await flush(); };
const checkout = vi.fn();
const added = vi.fn();
const open = async (who = "codex-8", machine = "remotehost") => {
  await act(async () => root.render(<RemoteSeatCode project="trantor" seat={who} machine={machine} onCheckout={checkout} onAddToChat={added} />));
  await flush();
};

beforeEach(() => {
  commands = []; failure = null; ssh = "remotehost"; bodyFailure = false; patchFailure = false; truncated = false; delayedBody = null; bodyText = "remote unsaved contents\n";
  snapshot = {
    machine: "remotehost", branch: "seat/codex-8", upstream: null, ahead: 1, behind: null, base: "abc1234",
    status: [{ path: "src/a.ts", x: " ", y: "M" }, { path: "new.txt", x: "?", y: "?" }],
    counts: [{ path: "src/a.ts", plus: 1, minus: 1 }],
    committed: [{ path: "src/a.ts", plus: 1, minus: 1 }, { path: "deleted.txt", plus: 0, minus: 1 }], log: [],
  };
  // Node 26 ships an inert global localStorage that shadows happy-dom's: stub a real one
  const mem = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, v); },
    removeItem: (k: string) => { mem.delete(k); }, clear: () => mem.clear(), key: () => null, length: 0,
  });
  takeOpenIntent("trantor");
  mockIPC((command, args) => {
    // SAFETY: Tauri command arguments are the named object supplied by the wrappers under test.
    const named = (args ?? {}) as { path?: string; machine?: string; agent?: string; scope?: string };
    commands.push({ command, args: named });
    if (command === "machine_ssh") return ssh;
    if (command === "remote_seat_snapshot") { if (failure) throw new Error(failure); return JSON.stringify(snapshot); }
    if (command === "remote_file_body") {
      if (bodyFailure || named.path === "deleted.txt") throw new Error("File no longer exists");
      if (delayedBody && named.path === "src/a.ts") return delayedBody;
      return JSON.stringify({ text: bodyText, bytes: bodyText.length, truncated });
    }
    if (command === "remote_file_patch") {
      if (patchFailure) throw new Error("unreachable: SSH connection closed");
      const path = named.path;
      return JSON.stringify({ patch: `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+remote change\n`, truncated });
    }
    if (command === "git_panel") return JSON.stringify({ branch: "main", upstream: null, remote: null, ahead: 0, behind: 0, status: [], counts: [], log: [] });
    if (command === "git_stash_list") return "[]";
    if (command === "git_branch_list") return JSON.stringify({ current: "main", branches: [] });
    if (command === "plugin:event|listen") return 1;
    return null;
  });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); clearMocks(); vi.unstubAllGlobals(); takeOpenIntent("trantor"); checkout.mockClear(); added.mockClear(); });

describe("remote seat review document", () => {
  it("carries the Workspace remote seat through to its real changes, diff and read-only file", async () => {
    const navigate = vi.fn();
    await act(async () => root.render(<SeatBar project="trantor" seat={seat} crew={crew} card={undefined} tab="terminal" onTab={() => {}} changed={2} onNavigate={navigate} onMessage={() => {}} />));
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="More actions for codex-8"]')?.click());
    // #14554: the review moved into the seat's "..." menu.
    await act(async () => [...host.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(b => b.textContent?.includes("Review codex-8's worktree"))?.click());
    expect(navigate).toHaveBeenCalledWith("workspace");
    expect(takeOpenIntent("trantor")).toEqual({ kind: "source-control", seat: "codex-8", machine: "remotehost" });
    await open();
    expect(host.textContent).toContain("codex-8's worktree on remotehost, read only");
    expect(host.querySelector('nav[aria-label="Remote changed files"]')?.textContent).toContain("new.txt");
    expect(host.querySelector('[data-diff-scroll]')?.textContent).toContain("remote change");
    expect(commands).toContainEqual({ command: "machine_ssh", args: { machine: "remotehost" } });
    expect(commands).toContainEqual({ command: "remote_seat_snapshot", args: argsFor() });
    expect(commands).toContainEqual({ command: "remote_file_patch", args: argsFor("src/a.ts") });
    await click("File");
    expect(host.querySelector('[aria-label="Remote file contents"]')?.textContent).toBe(bodyText);
    expect(commands).toContainEqual({ command: "remote_file_body", args: argsFor("src/a.ts") });
    expect(host.querySelector('[contenteditable="true"], input, textarea')).toBeNull();
    expect([...host.querySelectorAll("button")].some(b => /Save|Stage|Discard|Commit/.test(b.textContent ?? ""))).toBe(false);
    expect(commands.some(c => /^(git_|file_|seat_diff)/.test(c.command))).toBe(false);
  });

  it("keeps local seats on the existing git view: their intent names no machine", async () => {
    await act(async () => root.render(<SeatBar project="trantor" seat={{ ...seat, machine: undefined }} crew={crew} card={undefined} tab="terminal" onTab={() => {}} changed={0} onNavigate={() => {}} onMessage={() => {}} />));
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="More actions for codex-8"]')?.click());
    await act(async () => [...host.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(b => b.textContent?.includes("Review codex-8's worktree"))?.click());
    expect(takeOpenIntent("trantor")).toEqual({ kind: "source-control", seat: "codex-8", machine: undefined });
    expect(commands.some(c => c.command.startsWith("remote_"))).toBe(false);
  });

  it("shows an SSH error in place and retries with Refresh", async () => {
    failure = "unreachable: SSH connection refused";
    await open();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain(failure);
    expect(host.textContent).not.toContain("No changed files");
    failure = null;
    await click("Refresh");
    expect(host.querySelector('[data-diff-scroll]')?.textContent).toContain("remote change");
  });

  it("explains missing SSH configuration without opening a local checkout", async () => {
    ssh = null; await open();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("No SSH target is configured for remotehost");
    expect(commands.some(c => c.command === "remote_seat_snapshot" || c.command === "git_panel")).toBe(false);
  });

  it("refreshes the snapshot, body and patch, keeping a selected path that still exists", async () => {
    await open();
    await act(async () => host.querySelector<HTMLButtonElement>('button[title="new.txt"]')?.click()); await flush();
    bodyText = "fresh remote body";
    await click("Refresh"); await click("File");
    expect(host.querySelector('[aria-label="Remote file contents"]')?.textContent).toBe(bodyText);
    expect(commands.filter(c => c.command === "remote_seat_snapshot")).toHaveLength(2);
    expect(commands.filter(c => c.command === "remote_file_patch" && c.args.path === "new.txt")).toHaveLength(2);
  });

  it("shows empty snapshots honestly and drops a selection removed by refresh", async () => {
    await open(); snapshot.status = []; snapshot.committed = [];
    await click("Refresh");
    expect(host.textContent).toContain("No changed files in this remote worktree");
    expect(host.querySelector('[aria-label="Remote file viewer"]')).toBeNull();
  });

  it("keeps deleted-file diffs readable when their body is unavailable", async () => {
    await open();
    await act(async () => host.querySelector<HTMLButtonElement>('button[title="deleted.txt"]')?.click()); await flush();
    expect(host.querySelector('[data-diff-scroll]')?.textContent).toContain("remote change");
    await click("File");
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("File no longer exists");
  });

  it("shows patch transport failures without hiding a readable body", async () => {
    patchFailure = true; await open();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("unreachable: SSH connection closed");
    await click("File");
    expect(host.querySelector('[aria-label="Remote file contents"]')?.textContent).toBe(bodyText);
  });

  it("labels truncated bodies and patches", async () => {
    truncated = true; await open();
    expect(host.textContent).toContain("This diff is too large");
    await click("File"); expect(host.textContent).toContain("This file is too large");
  });

  it("ignores a late body from the previous selection", async () => {
    let resolveBody: (body: string) => void = () => {};
    delayedBody = new Promise(resolve => { resolveBody = resolve; });
    await open();
    await act(async () => host.querySelector<HTMLButtonElement>('button[title="new.txt"]')?.click()); await flush();
    await click("File");
    await act(async () => resolveBody(JSON.stringify({ text: "stale body", bytes: 10, truncated: false }))); await flush();
    expect(host.querySelector('[aria-label="Remote file contents"]')?.textContent).toBe(bodyText);
  });

  it("reads another seat when the document names one, and hands Open project checkout to the host", async () => {
    await open("kimi-9", "other-host");
    expect(host.textContent).toContain("kimi-9's worktree on other-host, read only");
    expect(commands.some(c => c.command === "remote_seat_snapshot" && c.args.agent === "kimi-9" && c.args.machine === "other-host")).toBe(true);
    await click("Open project checkout");
    expect(checkout).toHaveBeenCalledOnce();
  });

  // #13938: a sidebar row click names the file; the view opens on its diff, not the first row's.
  it("focuses the file the opening click named", async () => {
    await act(async () => root.render(<RemoteSeatCode project="trantor" seat="codex-8" machine="remotehost" path="new.txt" onCheckout={checkout} onAddToChat={added} />));
    await flush();
    expect(commands).toContainEqual({ command: "remote_file_patch", args: argsFor("new.txt") });
    expect(commands.some(c => c.command === "remote_file_patch" && c.args.path === "src/a.ts")).toBe(false);
    expect(host.querySelector('button[title="new.txt"]')?.getAttribute("aria-pressed")).toBe("true");
  });

  it("moves the selection when the document's named file changes, and drops it when it goes away", async () => {
    await act(async () => root.render(<RemoteSeatCode project="trantor" seat="codex-8" machine="remotehost" path="src/a.ts" onCheckout={checkout} onAddToChat={added} />));
    await flush();
    await act(async () => root.render(<RemoteSeatCode project="trantor" seat="codex-8" machine="remotehost" path="new.txt" onCheckout={checkout} onAddToChat={added} />));
    await flush();
    expect(commands.some(c => c.command === "remote_file_patch" && c.args.path === "new.txt")).toBe(true);
    await act(async () => root.render(<RemoteSeatCode project="trantor" seat="codex-8" machine="remotehost" onCheckout={checkout} onAddToChat={added} />));
    await flush();
    // No named file any more: the first row is the selection again, like a fresh open.
    expect(host.querySelector('button[title="src/a.ts"]')?.getAttribute("aria-pressed")).toBe("true");
  });

  it("hides Open project checkout when no host provides one", async () => {
    await act(async () => root.render(<RemoteSeatCode project="trantor" seat="codex-8" machine="remotehost" />));
    await flush();
    expect(host.textContent).toContain("codex-8's worktree on remotehost, read only");
    expect(button("Open project checkout")).toBeUndefined();
  });
});
