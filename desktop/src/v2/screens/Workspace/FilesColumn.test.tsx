// @vitest-environment happy-dom
// #13987/#14044 drill: the left column is a source control sidebar that folds to a rail, resizes,
// remembers itself, opens files, and routes changes and commits to review or document tabs. Fakes sit at the
// Tauri IPC and the hub transport only; the terminal is injected through panes.tsx like Workspace.test does.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { HubClient } from "../../../shared/api/client";
import { MODE_KEY } from "../../shell/shellMode";
import { queueReviewMessage, takeReviewMessage } from "../../ui/ScmSidebar/reviewScope";
import { takeOpenIntent, setOpenIntent } from "../../shell/openIntent";
import { resetOpenTabs } from "../Code/useTabs";
import { getPanelSlot, togglePanel } from "../../shell/panelSlots";
import { WorkspaceScreen } from "./index";
import { DEFAULT_PANES, WorkspacePanesContext } from "./panes";
import { OPEN_KEY, FILES_OPEN_KEY, REVIEWS_RIGHT_KEY, reviewTargetKey } from "./chatColumnState";
import { LEGACY_KEYS, sizeKey } from "./layoutState";

// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PANES = { ...DEFAULT_PANES, TerminalPane: () => <div data-testid="terminal" />, RightPanel: ({ reviewDraft }: ComponentProps<typeof DEFAULT_PANES.RightPanel>) => <section aria-label="Project panel">{reviewDraft?.text}</section> };
const client = () => new HubClient("http://hub.test", async () => ({ status: 200, body: JSON.stringify({ peers: [], tasks: [], holds: [] }) }));
const ROOTS = JSON.stringify([{ name: "README.md", path: "README.md", dir: false }]);
const PANEL = {
  branch: "main", upstream: "origin/main", ahead: 0, behind: 0,
  status: [{ path: "bin/a.mjs", x: " ", y: "M" }, { path: "src/staged.ts", x: "M", y: " " }],
  counts: [{ path: "bin/a.mjs", plus: 4, minus: 1 }],
  log: [{ sha: "abc1234", author: "orchestrator", when: "2 hours ago", subject: "#13988 Land the checkout panel" }],
};

let host: HTMLDivElement;
let root: Root;
let navigated: string[];
let herdrSeatsReply = "[]";
let conflicted = false;
let worktreesReply = "[]";
// #13938: codex-8 as a remotehost seat — no local worktree, so git_panel fails for it.
let remoteSeat = false;
let worktreeStatusReply: string | null = null;
// #14633: an untracked file the panel reports, and what a git_stage call staged.
let untrackedPath: string | null = null;
let stagedPaths: string[] = [];
let ipc: { command: string; args: unknown }[] = [];
const REMOTE_SNAPSHOT = JSON.stringify({
  machine: "remotehost", branch: "seat/codex-8", upstream: null, ahead: 1, behind: null, base: "abc1234",
  status: [{ path: "bin/cli.mjs", x: " ", y: "M" }],
  counts: [{ path: "bin/cli.mjs", plus: 2, minus: 1 }],
  committed: [{ path: "bin/cli.mjs", plus: 2, minus: 1 }], log: [],
});
beforeEach(() => {
  navigated = [];
  herdrSeatsReply = "[]";
  conflicted = false;
  worktreesReply = "[]";
  remoteSeat = false;
  worktreeStatusReply = null;
  untrackedPath = null;
  stagedPaths = [];
  ipc = [];
  const mem = new Map<string, string>([["trantor.browser.defaultMode", "column"]]);
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, v); },
    removeItem: (k: string) => { mem.delete(k); }, clear: () => mem.clear(), key: () => null, length: 0,
  });
  mockIPC((command, payload) => {
    ipc.push({ command, args: payload });
    if (command === "git_worktrees") return worktreesReply;
    if (command === "herdr_seats") return herdrSeatsReply;
    if (command === "identity_name") return "operator";
    if (command === "project_files") return ROOTS;
    // #13938: the remote reads ride the existing machines.<label>.ssh transport.
    if (command === "hub_for_project") return "http://hub.test";
    if (command === "machine_ssh") return "remotehost";
    if (command === "remote_seat_snapshot") return REMOTE_SNAPSHOT;
    if (command === "remote_file_patch") {
      // SAFETY: mockIPC types payload as unknown; remote_file_patch is invoked with named args.
      const path = ((payload ?? {}) as { path?: string }).path ?? "bin/cli.mjs";
      return JSON.stringify({ patch: `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+remote change\n`, truncated: false });
    }
    if (command === "remote_file_body") return JSON.stringify({ text: "remote body\n", bytes: 12, truncated: false });
    if (command === "hub_request") {
      // SAFETY: mockIPC types payload as unknown; hub_request is invoked with { base, method, path, body }.
      const args = (payload ?? {}) as { path?: string };
      if (worktreeStatusReply && args.path?.startsWith("/worktree-status")) return { status: 200, body: worktreeStatusReply };
      return { status: 200, body: JSON.stringify({ statuses: [] }) };
    }
    if (command === "git_stage") {
      // SAFETY: mockIPC types payload as unknown; git_stage is invoked with { project, paths, unstage }.
      const args = (payload ?? {}) as { paths?: string[]; unstage?: boolean };
      if (!args.unstage) stagedPaths = [...stagedPaths, ...(args.paths ?? [])];
      return null;
    }
    if (command === "git_panel") {
      // SAFETY: mockIPC types payload as unknown; git_panel is invoked with an object of named args.
      const args = (payload ?? {}) as { agent?: string; scope?: string };
      if (args.agent) {
        if (remoteSeat) throw new Error("no worktree on this machine");
        return JSON.stringify({ ...PANEL, branch: `seat/${args.agent}`, upstream: null, ahead: 3, behind: null });
      }
      const untracked = untrackedPath
        ? [{ path: untrackedPath, x: stagedPaths.includes(untrackedPath) ? "A" : "?", y: stagedPaths.includes(untrackedPath) ? " " : "?" }]
        : [];
      return JSON.stringify(conflicted
        ? { ...PANEL, status: [...PANEL.status, ...untracked, { path: "src/c.ts", x: "U", y: "U" }] }
        : { ...PANEL, status: [...PANEL.status, ...untracked] });
    }
    if (command === "file_diff") return "";
    if (command === "git_show") return JSON.stringify({ sha: "abc1234", files: [{ path: "bin/a.mjs", status: "M", plus: 1, minus: 1 }], patch: "", truncated: false });
    if (command === "git_commit_meta") return JSON.stringify({ sha: "abc1234", author: "orchestrator", when: "2 hours ago", subject: "Land the checkout panel", message: "Land the checkout panel", parents: [], github_url: null });
    if (command === "plugin:event|listen") return 1;
    return null;
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove(); clearMocks(); vi.unstubAllGlobals();
  takeOpenIntent("trantor");
  resetOpenTabs();
  takeReviewMessage("trantor");
});

// #14619: the open documents, by id, and whether the centre shows them instead of the seat.
const docTabs = () => [...host.querySelectorAll('[role="tablist"][aria-label="Open documents"] [role="tab"]')].map(t => t.id.replace(/^doc-tab-/, ""));
const docsShown = () => !host.querySelector('[data-slot="documents"]')?.classList.contains("hidden");
const settle = () => act(async () => { await new Promise(r => setTimeout(r, 20)); });
const mountScreen = async (c?: ReturnType<typeof client>) => {
  await act(async () => {
    root.render(<WorkspacePanesContext.Provider value={PANES}>
      <WorkspaceScreen client={c ?? client()} project="trantor" onNavigate={s => { navigated.push(s); }} />
    </WorkspacePanesContext.Provider>);
  });
  await settle();
  await settle();
};
const handle = () => host.querySelector<HTMLElement>('[role="separator"][aria-label="Resize files"]');
const column = () => host.querySelector<HTMLElement>('aside[aria-label="Source control"]');
const rail = () => host.querySelector<HTMLElement>('aside[aria-label="Files rail"]');
const byLabel = (label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
const click = (el: Element | null) => act(async () => { if (el instanceof HTMLElement) el.click(); });
const widthNow = () => Number(handle()?.getAttribute("aria-valuenow"));
const key = (k: string) => act(async () => { handle()?.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true })); });
const pointer = (type: string, clientX: number, target: EventTarget) => act(async () => {
  target.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX }));
});

describe("defaults by mode", () => {
  it.each(["orchestrator", "mixed", "developer"])("opens Changes with a single commit area and row actions in %s", async mode => {
    localStorage.setItem(MODE_KEY, mode);
    await mountScreen();
    expect(rail()).toBeNull();
    const sidebar = column();
    expect(sidebar?.querySelector('[aria-label="Source control view"] [aria-pressed="true"]')?.textContent).toBe("Changes");
    expect(sidebar?.querySelectorAll("#v2-commit-msg")).toHaveLength(1);
    expect(sidebar?.querySelector("[data-scm-scroller]")?.firstElementChild?.querySelector("#v2-commit-msg")).toBeTruthy();
    expect(byLabel("Stage bin/a.mjs")?.disabled).toBe(false);
    expect(byLabel("Unstage src/staged.ts")?.disabled).toBe(false);
    expect(byLabel("Discard bin/a.mjs")?.disabled).toBe(mode !== "developer");
    await click(sidebar?.querySelector('button[title="Show the diff for bin/a.mjs"]') ?? null);
    expect(host.querySelector('[data-region="center"] [data-review-target="diff:"]')).toBeTruthy();
    expect(host.querySelector('aside[aria-label="Session column"]')).toBeTruthy();
  });

  it("a stored choice beats the mode default", async () => {
    localStorage.setItem(MODE_KEY, "developer");
    localStorage.setItem(FILES_OPEN_KEY, "false");
    await mountScreen();
    expect(rail()).not.toBeNull();
  });
});

describe("collapse and persistence", () => {
  it("opens from the rail, collapses from the top bar's left toggle, and remembers both", async () => {
    localStorage.setItem(FILES_OPEN_KEY, "false");
    await mountScreen();
    expect(byLabel("Open files")?.title).toBeTruthy();
    await click(byLabel("Open files"));
    expect(column()).not.toBeNull();
    expect(localStorage.getItem(FILES_OPEN_KEY)).toBe("true");
    expect(getPanelSlot("left")?.open).toBe(true);
    // #14512: the double-chevron collapse button is gone; the slot the screen registered is the way.
    expect(byLabel("Collapse files")).toBeNull();
    await act(async () => { togglePanel("left"); });
    expect(rail()).not.toBeNull();
    expect(localStorage.getItem(FILES_OPEN_KEY)).toBe("false");
    expect(getPanelSlot("left")?.open).toBe(false);
  });
});

describe("resizing", () => {
  // #14618: a 1024px window with chat open at 340 leaves files 1000 - 360 - 340 = 300 at most.
  beforeEach(() => { localStorage.setItem(FILES_OPEN_KEY, "true"); vi.stubGlobal("innerWidth", 1024); });

  it("is a vertical separator on the right edge with min 180 and the max the other panes leave", async () => {
    await mountScreen();
    expect(handle()?.getAttribute("aria-orientation")).toBe("vertical");
    expect(handle()?.getAttribute("aria-valuemin")).toBe("180");
    expect(handle()?.getAttribute("aria-valuemax")).toBe("596");
    await act(async () => { togglePanel("right"); });
    expect(handle()?.getAttribute("aria-valuemax")).toBe("300");
    expect(widthNow()).toBe(240);
  });

  it("dragging right widens it and the width persists per project and layout", async () => {
    await mountScreen();
    const h = handle();
    if (!h) throw new Error("no handle");
    await pointer("pointerdown", 300, h);
    await pointer("pointermove", 340, window);
    await pointer("pointerup", 340, window);
    expect(widthNow()).toBe(280);
    expect(localStorage.getItem(sizeKey("orchestrator", "trantor", "left"))).toBe("280");
  });

  it("arrow keys move it 16px, double-click resets, and the clamps hold", async () => {
    await mountScreen();
    await key("ArrowRight");
    expect(widthNow()).toBe(256);
    await key("ArrowLeft");
    await key("ArrowLeft");
    expect(widthNow()).toBe(224);
    await act(async () => { handle()?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); });
    expect(widthNow()).toBe(240);
    for (let i = 0; i < 20; i++) await key("ArrowLeft");
    expect(widthNow()).toBe(180);
  });

  it("Developer mode keeps its own width, seeded once from the old global key", async () => {
    localStorage.setItem(LEGACY_KEYS.left, "260");
    localStorage.setItem(sizeKey("orchestrator", "trantor", "left"), "200");
    localStorage.setItem(MODE_KEY, "developer");
    await mountScreen();
    expect(widthNow()).toBe(260);
    expect(localStorage.getItem(sizeKey("developer", "trantor", "left"))).toBe("260");
    expect(localStorage.getItem(sizeKey("orchestrator", "trantor", "left"))).toBe("200");
  });

  it("opens as a drawer from the rail when the window is below the sum of the minima", async () => {
    vi.stubGlobal("innerWidth", 800);
    await mountScreen();
    expect(column()).toBeNull();
    await click(byLabel("Open files"));
    const drawer = host.querySelector<HTMLElement>('aside[aria-label="Source control drawer"]');
    expect(drawer?.style.width).toBe("240px");
    expect(drawer?.querySelector('[data-testid="scm-sidebar"]')).not.toBeNull();
    expect(localStorage.getItem(FILES_OPEN_KEY)).toBe("true");
  });
});

describe("panes as panels (#14250)", () => {
  beforeEach(() => { localStorage.setItem(FILES_OPEN_KEY, "true"); });

  it("the workspace exposes ambient chrome through its 6px padding and gap, and the files column is its own panel", async () => {
    await mountScreen();
    const ground = column()?.parentElement;
    expect(ground?.className).toContain("bg-transparent");
    expect(ground?.className).toContain("p-[6px]");
    expect(ground?.className).toContain("gap-[6px]");
    const pane = column()?.firstElementChild;
    expect(pane?.className).toContain("rounded-lg");
    expect(pane?.className).not.toContain("border-[var(--v2-edge)]");
    expect(pane?.className).toContain("bg-[var(--v2-panel)]");
    expect(pane?.className).toContain("overflow-hidden");
    expect(column()?.className).not.toContain("border-r");
    expect(handle()?.className).toContain("-right-[6px]");
  });

  it("the center holds the seat strip above the session without an empty preview", async () => {
    // SAFETY: a seat needs a hub peer, so this mount answers /peers with one live orchestrator.
    const seated = () => new HubClient("http://hub.test", async ({ path }) => {
      const peers = [{ session: "orchestrator:trantor", project: "trantor", online: true, kind: "agent", llm: "claude" }];
      if (path.startsWith("/peers")) return { status: 200, body: JSON.stringify({ peers }) };
      return { status: 200, body: JSON.stringify({ tasks: [], holds: [] }) };
    });
    await mountScreen(seated());
    await settle(); await settle();
    // #14619: the centre region stacks the panel and (in Developer) the bottom tools; the panel is its first child.
    const region = column()?.nextElementSibling;
    expect(region?.getAttribute("data-region")).toBe("center");
    const centre = region?.firstElementChild;
    expect(centre?.className).toContain("rounded-lg");
    expect(centre?.className).not.toContain("border-[var(--v2-edge)]");
    expect(centre?.className).toContain("bg-[var(--v2-panel)]");
    expect(centre?.className).toContain("overflow-hidden");
    expect(region?.nextElementSibling).toBeNull();
    expect(centre?.querySelector("[data-ws-seats]")).toBeTruthy();
    const frame = centre?.querySelector('[data-testid="terminal"]')?.closest<HTMLElement>("[data-seat-content]");
    expect(frame?.className).toContain("border");
    // The terminal frame, the seat tool bar and the tab row are full-width siblings of the one column: no horizontal inset or own radius.
    expect(frame?.className).not.toMatch(/(^|\s)(m[xlr]|p[xlr])-/);
    expect(frame?.style.margin).toBe("");
    expect(frame?.style.borderRadius).toBe("");
    expect(centre?.querySelector("[data-center-tabs]")?.parentElement).toBe(centre);
    expect(frame?.closest("[data-slot=\"seat\"]")?.parentElement).toBe(centre);
    const work = frame?.parentElement;
    expect(work?.className).not.toContain("rounded-xl");
    expect(work?.className).not.toContain("border");
  });

  it("the three columns are bounded containers of one radius and the grips are labelled separators", async () => {
    // SAFETY: a seat needs a hub peer, so this mount answers /peers with one live orchestrator.
    const seated = () => new HubClient("http://hub.test", async ({ path }) => {
      const peers = [{ session: "orchestrator:trantor", project: "trantor", online: true, kind: "agent", llm: "claude" }];
      if (path.startsWith("/peers")) return { status: 200, body: JSON.stringify({ peers }) };
      return { status: 200, body: JSON.stringify({ tasks: [], holds: [] }) };
    });
    await mountScreen(seated());
    await settle(); await settle();
    await act(async () => { togglePanel("right"); });
    const bodies = [...host.querySelectorAll<HTMLElement>("[data-workspace] [data-ws-column]")];
    expect(bodies.length).toBeGreaterThanOrEqual(3);
    for (const body of bodies) expect(body.className).toContain("rounded-lg");
    const grips = [...host.querySelectorAll<HTMLElement>('[data-workspace] [role="separator"]')];
    expect(grips.map(g => g.getAttribute("aria-label"))).toEqual(expect.arrayContaining(["Resize files", "Resize preview"]));
    for (const grip of grips) {
      expect(grip.className).toContain("cursor-col-resize");
      expect(grip.querySelector("[data-grip-track]")).not.toBeNull();
    }
  });

  it("only nested panes lose their border: the Workspace columns keep theirs", () => {
    const css = readFileSync(resolve(__dirname, "workspaceMotion.css"), "utf8");
    expect(css).toContain("[data-workspace] [data-v2-pane]:not([data-ws-column]) { border: 0; }");
    expect(css).not.toMatch(/\[data-workspace\] \[data-v2-pane\] \{ border: 0; \}/);
  });

  it("the closed rail is a rounded panel, not a border-r strip", async () => {
    localStorage.setItem(FILES_OPEN_KEY, "false");
    await mountScreen();
    expect(rail()?.className).toContain("rounded-lg");
    expect(rail()?.className).not.toContain("border-[var(--v2-edge)]");
    expect(rail()?.className).not.toContain("border-r");
  });
});

describe("the source control sidebar (#14044)", () => {
  beforeEach(() => { localStorage.setItem(FILES_OPEN_KEY, "true"); });

  it("reads the branch once, with the Changes and Files switch, the open Changes group and the history folded", async () => {
    await mountScreen();
    const col = column();
    expect(col?.getAttribute("aria-label")).toBe("Source control");
    expect(col?.querySelector("header")?.textContent).toContain("main");
    expect(col?.querySelector("[data-scope-pill]")).toBeNull();
    expect(col?.querySelector('[role="group"][aria-label="Source control view"] button[aria-pressed="true"]')?.textContent).toBe("Changes");
    expect(col?.querySelector('[data-section-body="changes"]')).not.toBeNull();
    expect(col?.querySelector('[data-section="commits"]')).not.toBeNull();
    expect(col?.querySelector('[data-section-body="commits"]')).toBeNull();
  });

  it("clicking a changed file opens its diff in the center review tab", async () => {
    await mountScreen();
    await click(column()?.querySelector('button[title="Show the diff for bin/a.mjs"]') ?? null);
    expect(navigated).toEqual([]);
    expect(docTabs()).toEqual([]);
    expect(docsShown()).toBe(false);
    expect(host.querySelector('[data-review-target="diff:"]')).not.toBeNull();
    expect(host.querySelector('[data-region="center"] [data-review-tab] [role="tab"]')?.getAttribute("title")).toContain("bin/a.mjs");
    expect(JSON.parse(localStorage.getItem(reviewTargetKey("trantor")) ?? "null")).toEqual({ kind: "diff", scope: null, path: "bin/a.mjs" });
  });

  it("clicking a commit opens its diff in the center review", async () => {
    await mountScreen();
    await click(column()?.querySelector('button[data-section-toggle="commits"]') ?? null);
    await click(column()?.querySelector('[data-sha="abc1234"]') ?? null);
    await settle();
    expect(navigated).toEqual([]);
    expect(docTabs()).toEqual([]);
    expect(host.querySelector('[data-review-target="commit:"]')).not.toBeNull();
    expect(host.querySelector('[data-region="center"]')?.textContent).toContain("Land the checkout panel");
    expect(host.querySelector('[data-testid="history-document"]')).toBeNull();
    await click(host.querySelector('[data-region="center"] button[title="bin/a.mjs"]') ?? null);
    expect(JSON.parse(localStorage.getItem(reviewTargetKey("trantor")) ?? "null")).toEqual({ kind: "commit", scope: null, sha: "abc1234", path: "bin/a.mjs" });
  });

  it("opens a diff document when review tabs are off", async () => {
    localStorage.setItem(REVIEWS_RIGHT_KEY, "false");
    await mountScreen();
    await click(column()?.querySelector('button[title="Show the diff for bin/a.mjs"]') ?? null);
    expect(docTabs()).toEqual(["diff::bin/a.mjs"]);
    expect(docsShown()).toBe(true);
    expect(host.querySelector("[data-review-target]")).toBeNull();
  });

  it("opens a center review even when the session is closed", async () => {
    localStorage.setItem(OPEN_KEY, "false");
    await mountScreen();
    await click(column()?.querySelector('button[data-section-toggle="commits"]') ?? null);
    await click(column()?.querySelector('[data-sha="abc1234"]') ?? null);
    expect(docTabs()).toEqual([]);
    expect(host.querySelector('[data-region="center"] [data-review-target="commit:"]')).toBeTruthy();
    expect(host.querySelector('[aria-label="Session rail"]')).toBeTruthy();
  });

  it("a landed commit picked inside center History opens a review beside its document tab", async () => {
    setOpenIntent("trantor", { kind: "commit", sha: "abc1234" });
    await mountScreen();
    expect(docTabs()).toEqual(["history:"]);
    await click(host.querySelector('[data-slot="documents"] [data-sha="abc1234"]') ?? null);
    await settle();
    expect(host.querySelector('[data-review-target="commit:"]')).not.toBeNull();
    expect(docTabs()).toEqual(["history:"]);
  });

  it("restores the project's reviewed file and scope", async () => {
    localStorage.setItem(reviewTargetKey("trantor"), JSON.stringify({ kind: "diff", scope: null, path: "src/staged.ts" }));
    await mountScreen();
    expect(host.querySelector('[data-review-target="diff:"]')).not.toBeNull();
    expect(host.querySelector('[data-region="center"] [data-review-tab] [role="tab"]')?.getAttribute("title")).toContain("src/staged.ts");
    expect(docTabs()).toEqual([]);
  });

  it("opens a file from the tree as an editor document", async () => {
    await mountScreen();
    await click([...(column()?.querySelectorAll("button") ?? [])].find(b => b.textContent === "Files") ?? null);
    await settle();
    const row = [...(column()?.querySelectorAll<HTMLElement>('[role="treeitem"]') ?? [])].find(b => b.textContent?.includes("README.md"));
    expect(row).toBeDefined();
    await click(row ?? null);
    expect(navigated).toEqual([]);
    expect(docTabs()).toEqual(["file::README.md"]);
  });

  // #14633: the untracked row's stage action is a visible, labeled chip — not the hover-only +.
  it("an untracked row shows a visible Stage action that moves it to Staged", async () => {
    localStorage.setItem(MODE_KEY, "developer");
    untrackedPath = "made/new.ts";
    await mountScreen();
    await settle();
    const changes = () => column()?.querySelector('[data-section-body="changes"]');
    const row = changes()?.querySelector('[data-change="made/new.ts"]');
    expect(row?.textContent).toContain("U");
    const stage = row?.querySelector<HTMLButtonElement>("[data-stage]");
    expect(stage?.textContent).toBe("Stage");
    expect(stage?.title).toContain("Stage");
    expect(changes()?.querySelector('[data-change="made/new.ts"] [data-stage]')?.textContent).toBe("Stage");
    await click(stage ?? null);
    await settle();
    expect(ipc.find(c => c.command === "git_stage")?.args).toMatchObject({ project: "trantor", paths: ["made/new.ts"], unstage: false });
    const stagedRow = column()?.querySelector('[data-section-body="staged"] [data-change="made/new.ts"]');
    expect(stagedRow).not.toBeNull();
    expect(stagedRow?.querySelector("[data-stage]")).toBeNull();
    expect(changes()?.querySelector('[data-change="made/new.ts"]')).toBeNull();
  });
});

describe("Workspace parity with the Code screen (#14344)", () => {
  beforeEach(() => { localStorage.setItem(FILES_OPEN_KEY, "true"); });

  it("a change opened from the sidebar keeps its row selected, like the open file in Code", async () => {
    await mountScreen();
    expect(column()?.querySelector('[data-change="bin/a.mjs"]')?.hasAttribute("data-selected")).toBe(false);
    await click(column()?.querySelector('button[title="Show the diff for bin/a.mjs"]') ?? null);
    expect(column()?.querySelector('[data-change="bin/a.mjs"]')?.getAttribute("data-selected")).toBe("true");
    expect(column()?.querySelector('[data-change="src/staged.ts"]')?.hasAttribute("data-selected")).toBe(false);
  });

  it("follows the active review when switching tabs and closing the last one", async () => {
    await mountScreen();
    await click(column()?.querySelector('button[title="Show the diff for bin/a.mjs"]') ?? null);
    const first = host.querySelector('[data-review-tab] [role="tab"]');
    await act(async () => { first?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); });
    await click(column()?.querySelector('button[title="Show the diff for src/staged.ts"]') ?? null);
    const selected = () => column()?.querySelector("[data-change][data-selected]")?.getAttribute("data-change");
    expect(selected()).toBe("src/staged.ts");
    await click(first);
    expect(selected()).toBe("bin/a.mjs");
    await click(host.querySelector('[aria-label="Close a.mjs"]'));
    expect(selected()).toBe("src/staged.ts");
    await click(host.querySelector('[aria-label="Close staged.ts"]'));
    expect(selected()).toBeUndefined();
  });

  it("a file opened from the tree keeps its row selected there too", async () => {
    await mountScreen();
    await click([...(column()?.querySelectorAll("button") ?? [])].find(b => b.textContent === "Files") ?? null);
    await settle();
    await click(column()?.querySelector('[role="treeitem"][data-path="README.md"]') ?? null);
    expect(column()?.querySelector('[role="treeitem"][data-path="README.md"]')?.getAttribute("data-selected")).toBe("true");
  });

  it("a conflicted file's Resolve opens the merge document on that file", async () => {
    conflicted = true;
    await mountScreen();
    const note = column()?.querySelector('[data-note="conflicts"]');
    expect(note?.textContent).toContain("in conflict");
    await click(note?.querySelector("button") ?? null);
    expect(navigated).toEqual([]);
    expect(docTabs()).toEqual(["conflict:"]);
  });

  it("the chip on a conflicted row opens the same merge view", async () => {
    conflicted = true;
    await mountScreen();
    await click(column()?.querySelector('[data-change="src/c.ts"] button[title="Resolve this conflict"]') ?? null);
    expect(navigated).toEqual([]);
    expect(docTabs()).toEqual(["conflict:"]);
  });
});

describe("Branches and seats (#14047)", () => {
  beforeEach(() => {
    localStorage.setItem(MODE_KEY, "developer");
    localStorage.setItem(FILES_OPEN_KEY, "true");
    herdrSeatsReply = JSON.stringify([{ project: "trantor", agent: "orchestrator", surface: "s1", kind: "orch" }]);
  });

  const seatPeersClient = () => new HubClient("http://hub.test", async ({ path }) => {
    const peers = [{ session: "codex-8:trantor", project: "trantor", online: true, kind: "agent", llm: "codex" }];
    if (path.startsWith("/peers")) return { status: 200, body: JSON.stringify({ peers }) };
    return { status: 200, body: JSON.stringify({ tasks: [], holds: [] }) };
  });

  // #13938 drill: the seat's changed files list from the hub, the diff read over ssh as a document.
  const remotehostSeatClient = () => new HubClient("http://hub.test", async ({ path }) => {
    const peers = [{ session: "codex-8:trantor", project: "trantor", online: true, kind: "agent", llm: "codex", machine: "remotehost" }];
    if (path.startsWith("/peers")) return { status: 200, body: JSON.stringify({ peers }) };
    return { status: 200, body: JSON.stringify({ tasks: [], holds: [] }) };
  });

  it("lists the main checkout and each seat with its branch and unlanded count", async () => {
    await mountScreen(seatPeersClient());
    await click(column()?.querySelector('button[data-section-toggle="branches"]') ?? null);
    const col = column();
    expect(col?.querySelector('button[data-scope-row="main"]')?.textContent).toContain("main checkout");
    const row = col?.querySelector<HTMLButtonElement>('button[data-scope-row="codex-8"]');
    expect(row?.textContent).toContain("codex-8");
    expect(row?.textContent).toContain("seat/codex-8");
    expect(row?.textContent).toContain("↑3");
    expect(row?.disabled).toBe(false);
  });

  it("clicking a seat row reads that seat's changes in the sidebar; the main row returns to the checkout", async () => {
    await mountScreen(seatPeersClient());
    await click(column()?.querySelector('button[data-section-toggle="branches"]') ?? null);
    await click(column()?.querySelector('button[data-scope-row="codex-8"]') ?? null);
    await settle(); await settle();
    expect(column()?.querySelector("header")?.textContent).toContain("seat/codex-8");
    expect(column()?.querySelector('button[data-scope-row="codex-8"]')?.getAttribute("aria-pressed")).toBe("true");
    await click(column()?.querySelector('button[data-scope-row="main"]') ?? null);
    await settle(); await settle();
    expect(column()?.querySelector("header")?.textContent).toContain("main");
    expect(column()?.querySelector('button[data-scope-row="main"]')?.getAttribute("aria-pressed")).toBe("true");
  });

  // #13938 drill, the leg 2.1.62 failed: a remote seat's changed-file row opens its diff vs base,
  // read over machines.remotehost.ssh, rendered by the local diff view.
  it("clicking a remotehost seat's changed file opens its diff in the center review", async () => {
    remoteSeat = true;
    worktreeStatusReply = JSON.stringify({
      statuses: [{
        seat: "codex-8", project: "trantor", machine: "remotehost", branch: "seat/codex-8", head: "a".repeat(40), ahead: 1,
        fileCount: 1, files: [{ path: "bin/cli.mjs", status: "M", added: 2, removed: 1 }], observedAt: 100, sequence: 1,
      }],
    });
    await mountScreen(remotehostSeatClient());
    await settle(); await settle();
    await click(column()?.querySelector('button[data-section-toggle="branches"]') ?? null);
    await click(column()?.querySelector('button[data-scope-row="codex-8"]') ?? null);
    const fileRow = column()?.querySelector<HTMLButtonElement>('button[data-remote-file="bin/cli.mjs"]');
    expect(fileRow).not.toBeNull();
    expect(column()?.querySelector('[data-remote-files="codex-8"]')?.textContent).toContain("remotehost · read only");
    await click(fileRow ?? null);
    await settle(); await settle();
    expect(navigated).toEqual([]);
    expect(docTabs()).toEqual([]);
    expect(host.querySelector('[data-review-target="diff:codex-8"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="remote-code"]')).not.toBeNull();
    expect(host.querySelector('[data-diff-scroll]')?.textContent).toContain("remote change");
    expect(ipc.find(c => c.command === "remote_file_patch")?.args).toMatchObject({ project: "trantor", agent: "codex-8", machine: "remotehost", path: "bin/cli.mjs" });
    expect(host.querySelector('[data-testid="remote-code"]')?.textContent).toContain("codex-8's worktree on remotehost, read only");
  });
});


describe("worktree review messaging", () => {
  it("takes a Code review message once the Workspace recipient is available", async () => {
    herdrSeatsReply = JSON.stringify([{ project: "trantor", agent: "orchestrator", surface: "s1", kind: "orch" }]);
    queueReviewMessage("trantor", { scope: "wt:/repo/agent-abc", name: "agent abc", files: 3 });
    await mountScreen();
    expect(host.querySelector('[aria-label="Project panel"]')?.textContent).toBe("About agent abc's worktree (3 files): ");
    expect(takeReviewMessage("trantor")).toBeUndefined();
  });
  it("opens a collapsed orchestrator chat with the reviewed agent and file count", async () => {
    localStorage.setItem(FILES_OPEN_KEY, "true");
    localStorage.setItem(OPEN_KEY, "false");
    localStorage.setItem(reviewTargetKey("trantor"), JSON.stringify({ kind: "diff", scope: null, path: "bin/a.mjs" }));
    herdrSeatsReply = JSON.stringify([{ project: "trantor", agent: "orchestrator", surface: "s1", kind: "orch" }]);
    worktreesReply = JSON.stringify([{ path: "/repo/agent-abcdef123", branch: "wt", kind: "agent", head: "abc", locked: false, last_activity: 0, changed: 2, ahead: 1 }]);
    await mountScreen();
    expect(host.querySelector('[aria-label="Session rail"]')).not.toBeNull();
    await click([...host.querySelectorAll("button")].find(b => b.textContent === "Review") ?? null);
    await settle();
    const ask = [...host.querySelectorAll("button")].find(b => b.textContent === "Ask the orchestrator");
    expect(ask?.disabled).toBe(false);
    await click(ask ?? null);
    expect(host.querySelector('[aria-label="Session column"]')).not.toBeNull();
    expect(host.querySelector('[aria-label="Project panel"]')?.closest("[inert]")).toBeNull();
    expect(host.querySelector('[aria-label="Project panel"]')?.textContent).toBe("About agent abcdef1's worktree (2 files): ");
  });
});
