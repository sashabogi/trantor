// @vitest-environment happy-dom
// #14047 drill: Branches and seats lists the main checkout and every seat with branch and unlanded
// count, marks the scope on screen, disables worktree-less seats with the reason in the title, and
// a row click re-scopes the sidebar. Fakes: Tauri IPC, an injected hub client and per-test localStorage.
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { BranchesSection } from "./BranchesSection";
import type { SeatInfo } from "../../screens/Code/model";
import type { WorktreeStatus } from "../../../shared/api/client";
import type { WorktreeStatusClient } from "./useWorktreeStatuses";

const stream = { listeners: new Set<(status: WorktreeStatus) => void>() };
const hiddenProperty = Object.getOwnPropertyDescriptor(document, "hidden");

// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const MAIN_PANEL = { branch: "main", upstream: "origin/main", ahead: 0, behind: 0, status: [], counts: [], log: [] };
const SEAT_PANEL = { branch: "seat/glm-5", upstream: null, ahead: 2, behind: null, status: [], counts: [], log: [] };

const SEATS: SeatInfo[] = [
  { seat: "glm-5", presence: "working", branch: "seat/glm-5", ahead: 2, machine: null, hasWorktree: true },
  { seat: "kimi-9", presence: "offline", branch: null, ahead: null, machine: "remotehost", hasWorktree: false },
];
const REMOTE: WorktreeStatus = {
  seat: "kimi-9", project: "trantor", machine: "remotehost", branch: "seat/kimi-9", head: "a".repeat(40), ahead: 1,
  fileCount: 2, files: [
    { path: "docs/live.md", status: "??", added: 12, removed: 0 },
    { path: "desktop/src/live.ts", status: " M", added: 3, removed: 1 },
  ], observedAt: 100, sequence: 1,
};

type IpcArgs = { scope?: string; agent?: string; limit?: number };
let calls: IpcArgs[];
let picked: (string | null)[];
let scope: string | null;
let statuses: WorktreeStatus[];
let statusReads: number;
let focused: boolean;
let hidden: boolean;
let client: WorktreeStatusClient;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  calls = []; picked = []; scope = "glm-5"; statuses = []; statusReads = 0; focused = true; hidden = false;
  stream.listeners.clear();
  client = {
    worktreeStatuses: async () => { statusReads += 1; return statuses; },
    streamWorktreeStatuses: (_project, listener) => {
      stream.listeners.add(listener);
      return () => stream.listeners.delete(listener);
    },
  };
  vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
  const mem = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, v); },
    removeItem: (k: string) => { mem.delete(k); }, clear: () => mem.clear(), key: () => null, length: 0,
  });
  mockIPC((command, payload) => {
    if (command !== "git_panel") return null;
    // SAFETY: mockIPC types payload as unknown; git_panel is invoked with an object of named args.
    const args = (payload ?? {}) as IpcArgs;
    calls.push(args);
    return JSON.stringify(args.agent ? SEAT_PANEL : MAIN_PANEL);
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  if (hiddenProperty) Object.defineProperty(document, "hidden", hiddenProperty);
  else Reflect.deleteProperty(document, "hidden");
  host.remove(); clearMocks(); stream.listeners.clear(); vi.unstubAllGlobals(); vi.restoreAllMocks();
});

const flush = () => act(async () => { await new Promise(r => setTimeout(r, 20)); });
const render = async () => {
  await act(async () => {
    root.render(<BranchesSection project="trantor" scope={scope} seats={SEATS} onPickScope={s => picked.push(s)} client={client} />);
  });
  await flush();
};
const click = (el: Element | null) => act(async () => { if (el instanceof HTMLElement) el.click(); });
const row = (name: string) => host.querySelector<HTMLButtonElement>(`button[data-scope-row="${name}"]`);
const emitStatus = (status: WorktreeStatus) => act(async () => {
  for (const listener of stream.listeners) listener(status);
});

describe("Branches and seats", () => {
  it("reads the main checkout's branch through the git bridge and labels the row", async () => {
    await render();
    expect(calls).toEqual([{ project: "trantor", scope: "project" }]);
    expect(row("main")?.textContent).toContain("main");
    expect(row("main")?.textContent).toContain("main checkout");
    expect(row("main")?.title).toContain("main");
  });

  it("lists every seat with its label, branch and unlanded count", async () => {
    await render();
    expect(row("glm-5")?.textContent).toContain("glm-5");
    expect(row("glm-5")?.textContent).toContain("seat/glm-5");
    expect(row("glm-5")?.textContent).toContain("↑2");
  });

  it("marks the scope on screen current and only that row", async () => {
    await render();
    expect(row("glm-5")?.getAttribute("aria-pressed")).toBe("true");
    expect(row("main")?.getAttribute("aria-pressed")).toBe("false");
    expect(row("kimi-9")?.getAttribute("aria-pressed")).toBe("false");
  });

  it("a seat row click re-scopes, the main row goes back to the checkout", async () => {
    await render();
    await click(row("glm-5"));
    await click(row("main"));
    expect(picked).toEqual(["glm-5", null]);
  });

  it.each(["missing", "failed"])("selects a remote seat when its status read is %s", async failure => {
    scope = null;
    if (failure === "failed") client.worktreeStatuses = async () => { throw new Error("hub unavailable"); };
    await render();
    const kimi = row("kimi-9");
    expect(kimi?.disabled).toBe(false);
    await click(kimi);
    expect(picked).toEqual(["kimi-9"]);
    scope = picked[0];
    await render();
    expect(row("kimi-9")?.getAttribute("aria-pressed")).toBe("true");
    expect(row("main")?.getAttribute("aria-pressed")).toBe("false");
    expect(host.textContent).not.toContain("No changed files.");
  });

  it("a remote snapshot enables the row and selects its scope and keeps its read-only changed files", async () => {
    statuses = [REMOTE];
    await render();
    const kimi = row("kimi-9");
    expect(kimi?.disabled).toBe(false);
    expect(kimi?.textContent).toContain("seat/kimi-9");
    expect(kimi?.textContent).toContain("↑1");
    expect(kimi?.textContent).toContain("2 files");
    await click(kimi);
    expect(kimi?.getAttribute("aria-expanded")).toBe("true");
    const files = host.querySelector('[data-remote-files="kimi-9"]');
    expect(files?.textContent).toContain("remotehost · read only");
    expect(files?.textContent).toContain("docs/live.md");
    expect(files?.textContent).toContain("desktop/src/live.ts");
    expect(files?.textContent).toContain("+12");
    expect(files?.textContent).toContain("−1");
    expect(files?.textContent).toContain(" M");
    expect(picked).toEqual(["kimi-9"]);
    scope = "kimi-9";
    await render();
    expect(row("kimi-9")?.getAttribute("aria-pressed")).toBe("true");
    expect(host.querySelector('[data-remote-files="kimi-9"]')).not.toBeNull();
  });

  // #13938: the remote file rows carry the click that opens the diff — the 2.1.62 drill's missing leg.
  it("a remote file row is a button that opens that file's diff without changing scope", async () => {
    statuses = [REMOTE];
    const opened: { seat: string; machine: string; path: string }[] = [];
    await act(async () => {
      root.render(<BranchesSection project="trantor" scope={scope} seats={SEATS} onPickScope={s => picked.push(s)}
        onOpenRemoteFile={(seat, machine, path) => { opened.push({ seat, machine, path }); }} client={client} />);
    });
    await flush();
    await click(row("kimi-9"));
    const fileRow = host.querySelector<HTMLButtonElement>('button[data-remote-file="docs/live.md"]');
    expect(fileRow).not.toBeNull();
    expect(fileRow?.title).toContain("diff vs base");
    expect(fileRow?.title).toContain("remotehost");
    await click(fileRow);
    expect(opened).toEqual([{ seat: "kimi-9", machine: "remotehost", path: "docs/live.md" }]);
    expect(picked).toEqual(["kimi-9"]);
  });

  it("without an opener the remote file rows stay plain rows, nothing fires", async () => {
    statuses = [REMOTE];
    await render();
    await click(row("kimi-9"));
    expect(host.querySelector('button[data-remote-file]')).toBeNull();
  });

  it("a stream event updates branch, ahead and changed-file count in place", async () => {
    statuses = [{ ...REMOTE, branch: "seat/old", ahead: 0, fileCount: 0, files: [], observedAt: 99 }];
    await render();
    expect(row("kimi-9")?.textContent).toContain("seat/old");
    expect(row("kimi-9")?.textContent).toContain("0 files");
    await emitStatus(REMOTE);
    expect(row("kimi-9")?.textContent).toContain("seat/kimi-9");
    expect(row("kimi-9")?.textContent).toContain("↑1");
    expect(row("kimi-9")?.textContent).toContain("2 files");
  });

  it("a local seat shows its live count and still opens the full worktree scope", async () => {
    statuses = [{ ...REMOTE, seat: "glm-5", machine: "mac", branch: "seat/glm-live", ahead: 4, fileCount: 3, files: [] }];
    await render();
    expect(row("glm-5")?.textContent).toContain("seat/glm-live");
    expect(row("glm-5")?.textContent).toContain("↑4");
    expect(row("glm-5")?.textContent).toContain("3 files");
    await click(row("glm-5"));
    expect(picked).toEqual(["glm-5"]);
  });

  it("reads the initial remote status while unfocused without opening a stream", async () => {
    focused = false;
    statuses = [REMOTE];
    await render();
    expect(statusReads).toBe(1);
    expect(stream.listeners.size).toBe(0);
    expect(row("kimi-9")?.textContent).toContain("seat/kimi-9");
    await click(row("kimi-9"));
    expect(picked).toEqual(["kimi-9"]);
    expect(host.querySelector('[data-remote-files="kimi-9"]')?.textContent).toContain("docs/live.md");
    await act(async () => { focused = true; window.dispatchEvent(new Event("focus")); });
    await flush();
    expect(statusReads).toBe(2);
    expect(stream.listeners.size).toBe(1);
  });

  it("finishes the unfocused initial read after StrictMode restarts its effect", async () => {
    focused = false;
    statuses = [REMOTE];
    await act(async () => {
      root.render(<StrictMode><BranchesSection project="trantor" scope={scope} seats={SEATS}
        onPickScope={s => picked.push(s)} client={client} /></StrictMode>);
    });
    await flush();
    expect(row("kimi-9")?.textContent).toContain("seat/kimi-9");
    expect(stream.listeners.size).toBe(0);
  });

  it("closes the stream while unfocused or hidden and catches up once on return", async () => {
    await render();
    expect(statusReads).toBe(1);
    expect(stream.listeners.size).toBe(1);
    await act(async () => { focused = false; window.dispatchEvent(new Event("blur")); });
    expect(stream.listeners.size).toBe(0);
    statuses = [REMOTE];
    await flush();
    expect(statusReads).toBe(1);
    await act(async () => { focused = true; hidden = true; window.dispatchEvent(new Event("focus")); });
    expect(stream.listeners.size).toBe(0);
    expect(statusReads).toBe(1);
    await act(async () => { hidden = false; document.dispatchEvent(new Event("visibilitychange")); });
    await flush();
    expect(statusReads).toBe(2);
    expect(stream.listeners.size).toBe(1);
    expect(row("kimi-9")?.textContent).toContain("2 files");
  });

  it("no seats says so instead of stub rows", async () => {
    await act(async () => {
      root.render(<BranchesSection project="trantor" scope={null} seats={[]} onPickScope={s => picked.push(s)} client={client} />);
    });
    await flush();
    expect(host.textContent).toContain("No seat sessions for this project.");
  });

  it("#18107: a direct agent row shows under the seats and lifts the empty line", async () => {
    const directAgents = [{ project: "trantor", agent: "codex", pid: 104, folder: "/home/op/3d/codex-yeva", started_ms: Date.now() - 3 * 60_000 }];
    await act(async () => {
      root.render(<BranchesSection project="trantor" scope={null} seats={[]} directAgents={directAgents} directAgentsPolicy="warn"
        onPickScope={s => picked.push(s)} client={client} />);
    });
    await flush();
    const row = host.querySelector("[data-direct-agent]")!;
    expect(row).not.toBeNull();
    expect(row.textContent).toContain("codex");
    expect(row.textContent).toContain("/home/op/3d/codex-yeva");
    expect(row.textContent).toContain("3m ago");
    expect(host.textContent).not.toContain("No seat sessions for this project.");
    // SAFETY: the row above renders the policy dot for every policy level.
    expect((row.querySelector("[data-policy-dot]") as HTMLElement).style.background).toBe("var(--v2-warn)");
  });
});
