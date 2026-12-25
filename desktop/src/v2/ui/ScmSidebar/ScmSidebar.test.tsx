// @vitest-environment happy-dom
// #14044 drill: the source control sidebar's header, change groups, Files, Recent commits,
// remembered sections and clicks; #14047 ahead/behind + seats rows; #14344 one scroller, the
// Changes / Files switch, folded history. Fakes: the Tauri IPC and a per-test localStorage.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReviewReader } from "./usePendingHunks";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { ScmSidebar } from "./index";
import { putGitPolicyMode } from "../../gitPolicy";
import { flatChanges, groupChanges } from "./ChangesSection";
import { readLandedSeen, readScmSectionOpen, readScmView, writeLandedSeen, writeScmSectionOpen, writeScmView, SCM_KEY_PREFIX } from "./sectionState";
import { useScopeGit } from "../../screens/Code/useScopeGit";
import type { SeatInfo } from "../../screens/Code/model";
import type { ScopeSnapshot, ScopeState } from "../../screens/Code/useScopeGit";

// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const STATUS = [
  { path: "bin/a.mjs", x: " ", y: "M" },
  { path: "src/staged.ts", x: "M", y: " " },
  { path: "fresh.ts", x: "?", y: "?" },
  { path: "src/c.ts", x: "U", y: "U" },
];
const LOG = [
  { sha: "abc1234def", author: "glm-5", when: "2 hours ago", subject: "#14044 Flat changes list" },
  { sha: "fedcba9876", author: "orchestrator", when: "5 hours ago", subject: "Land the sidebar" },
];
const PANEL = { branch: "seat/glm-5", upstream: null, remote: "origin", ahead: 2, behind: null, status: STATUS, counts: [{ path: "bin/a.mjs", plus: 4, minus: 1 }], log: LOG };
const SEAT_SNAP: ScopeSnapshot = { scope: "glm-5", branch: "seat/glm-5", upstream: null, remote: "origin", ahead: 2, behind: null, status: STATUS, counts: [{ path: "bin/a.mjs", plus: 4, minus: 1 }], log: LOG, seatBacked: true, readAt: Date.now() };
const CHECKOUT_SNAP: ScopeSnapshot = { scope: null, branch: "main", upstream: "origin/main", remote: "origin", ahead: 0, behind: 0, status: STATUS, counts: [], log: LOG, seatBacked: false, readAt: Date.now() };
const ROOTS = JSON.stringify([{ name: "README.md", path: "README.md", dir: false, status: "M" }]);
// #14697: what git_panel returns for the Landed read — a merge (first-parent files) and a commit.
const LANDED = [
  {
    sha: "m1e2d3c4", author: "orchestrator", when: "1 minute ago", subject: "Merge seat/glm-5 into wave7", merge: true,
    files: [
      { path: "src/v2/ui/LandedSection.tsx", status: "A", plus: 60, minus: 0 },
      { path: "desktop/src-tauri/src/lib.rs", status: "M", plus: 4, minus: 1 },
    ],
  },
  { sha: "bb9876a", author: "glm-5", when: "2 minutes ago", subject: "#14697 the landed read", merge: false, files: [{ path: "bin/a.mjs", status: "M", plus: 2, minus: 0 }] },
];
// #14721: a burst of merges — the case the collapsed one-line rows and the five-row cap exist for.
const SEVEN_LANDED = Array.from({ length: 7 }, (_, i) => ({
  sha: `m00000${i}`, author: "orchestrator", when: `${i + 1} minutes ago`, subject: `Merge seat/${i} into wave7`, merge: true,
  files: [{ path: `src/v2/f${i}.ts`, status: "M", plus: i + 1, minus: 0 }],
}));
const SEATS: SeatInfo[] = [
  { seat: "glm-5", presence: "working", branch: "seat/glm-5", ahead: 2, machine: null, hasWorktree: true },
  { seat: "kimi-9", presence: "offline", branch: null, ahead: null, machine: "remotehost", hasWorktree: false },
];

type IpcArgs = { since?: string; project?: string; agent?: string; scope?: string; path?: string; paths?: string[]; unstage?: boolean; message?: string; reference?: string; action?: string; side?: string };
type Call = { command: string; args: IpcArgs };
let calls: Call[];
type OpenedCommit = { sha: string; path?: string };
type Opened = { file: string[]; change: string[]; commit: OpenedCommit[] };
const opened: Opened = { file: [], change: [], commit: [] };
let picked: (string | null)[];
let fetchReply: (() => void | Promise<void>) | null;
let stashReply: string;
let mutations: number;
let worktreeReply: unknown[];
let conflicts: string[];
let created: string[];
let filesReply: string | null;
let panelReply: string | null;

let host: HTMLDivElement;
let root: Root;
let state: ScopeState = { kind: "ok", snap: SEAT_SNAP };
beforeEach(() => {
  calls = [];
  opened.file = []; opened.change = []; opened.commit = [];
  picked = [];
  fetchReply = null;
  stashReply = "[]";
  mutations = 0;
  worktreeReply = [];
  conflicts = [];
  created = [];
  filesReply = null;
  panelReply = null;
  state = { kind: "ok", snap: SEAT_SNAP };
  reviewReader = undefined;
  // Local seat mutations and stashes use Developer mode. Checkout tests set the mode explicitly.
  const mem = new Map<string, string>([["trantor.v2.mode", "developer"]]);
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, v); },
    removeItem: (k: string) => { mem.delete(k); }, clear: () => mem.clear(), key: () => null, length: 0,
  });
  mockIPC((command, payload) => {
    // SAFETY: mockIPC types payload as unknown; these commands are invoked with an object of named args.
    const args = (payload ?? {}) as IpcArgs;
    calls.push({ command, args });
    if (command === "project_files") return filesReply ?? ROOTS;
    // #14639: a created file lands untracked, as git reports it after the disk-only create.
    if (command === "git_panel") {
      if (panelReply) return panelReply;
      const untracked = created.map(path => ({ path, x: "?", y: "?" }));
      return JSON.stringify(untracked.length ? { ...PANEL, status: [...STATUS, ...untracked] } : PANEL);
    }
    if (command === "create_file") { created.push(String(args.path)); return ""; }
    if (command === "git_stage") return null;
    if (command === "git_commit") return "newsha";
    if (command === "git_fetch") return fetchReply?.();
    if (command === "git_discard") return "/Trash/Trantor discard test";
    if (command === "git_stash_list") return stashReply;
    if (command === "git_worktrees") return JSON.stringify(worktreeReply);
    if (command === "git_stash_save" || command === "git_stash_change") return null;
    if (command === "file_diff") return args.path === "bin/a.mjs" && args.side === "unstaged"
      ? "diff --git a/bin/a.mjs b/bin/a.mjs\n--- a/bin/a.mjs\n+++ b/bin/a.mjs\n@@ -1 +1 @@\n-a\n+b\n" : "";
    if (command === "git_apply_patch") return "applied";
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
});

const flush = () => act(async () => { await new Promise(r => setTimeout(r, 20)); });
let reviewReader: ReviewReader | undefined;
const render = async (project = "trantor", scope: string | null = "glm-5", selectedPath: string | null = null) => {
  await act(async () => {
    root.render(<ScmSidebar project={project} scope={scope} scopeName={scope ?? "project checkout"} state={state} seats={SEATS}
      onPickScope={s => picked.push(s)} onMutated={() => { mutations += 1; }} selectedPath={selectedPath}
      onOpenFile={p => opened.file.push(p)} onOpenChange={p => opened.change.push(p)} onOpenCommit={(s, path) => opened.commit.push({ sha: s, path })}
      onOpenConflict={p => conflicts.push(p)} reviewReader={reviewReader} />);
  });
  await flush(); await flush();
};
const click = (el: Element | null) => act(async () => { if (el instanceof HTMLElement) el.click(); });
const key = (el: Element | null, k: string) => act(async () => { el?.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true })); });
const byLabel = (label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
const sectionBody = (s: string) => host.querySelector(`[data-section-body="${s}"]`);
const openGroup = (s: string) => click(host.querySelector(`button[data-section-toggle="${s}"]`));
const showFiles = () => click([...host.querySelectorAll("button")].find(b => b.textContent === "Files") ?? null);
const typeMessage = async (text: string) => {
  const input = host.querySelector<HTMLInputElement>("#v2-commit-msg");
  await act(async () => {
    if (!input) return;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

describe("remote seat scope", () => {
  it("clicking a remote row without a status snapshot switches main's Landed to the seat", async () => {
    state = { kind: "ok", snap: { ...CHECKOUT_SNAP, landed: LANDED } };
    writeLandedSeen("remote-missing-status", null, "1234567");
    panelReply = JSON.stringify({ ...PANEL, status: [], counts: [], ahead: null,
      landed: { commits: [LANDED[1]], truncated: false, stale: false } });
    await render("remote-missing-status", null);
    await openGroup("branches");
    expect(host.querySelector('[data-landed="m1e2d3c4"]')).not.toBeNull();
    await click(host.querySelector('[data-scope-row="kimi-9"]'));
    await flush();
    expect(picked).toEqual(["kimi-9"]);
    expect(host.querySelector('[data-scope-row="kimi-9"]')?.getAttribute("aria-pressed")).toBe("true");
    expect(host.querySelector('[data-scope-row="main"]')?.getAttribute("aria-pressed")).toBe("false");
    expect(host.querySelector('[data-landed="m1e2d3c4"]')).toBeNull();
    expect(host.querySelector('[data-landed="bb9876a"]')).not.toBeNull();
    expect(host.textContent).toContain("Remote file status unavailable");
  });

  it("reads the selected remote seat's Landed and does not expose the host checkout's changes", async () => {
    state = { kind: "ok", snap: CHECKOUT_SNAP };
    writeLandedSeen("remote-seat-test", null, "1234567");
    panelReply = JSON.stringify({ ...PANEL, status: [], counts: [], ahead: null,
      landed: { commits: [LANDED[0]], truncated: false, stale: false } });
    await render("remote-seat-test", "kimi-9");
    expect(calls.some(c => c.command === "git_panel" && c.args.agent === "kimi-9" && c.args.since === "1234567")).toBe(true);
    expect(host.textContent).toContain("Reviewing kimi-9's work");
    expect(host.querySelector('[data-landed="m1e2d3c4"]')).not.toBeNull();
    expect(host.textContent).not.toContain("fresh.ts");
    expect(byLabel("Fetch from origin")?.disabled).toBe(true);
    expect(host.querySelector('[data-section-toggle="stashes"]')).toBeNull();
  });

  it("a remote seat with no stamped landings says it has nothing landed", async () => {
    panelReply = JSON.stringify({ ...PANEL, status: [], counts: [], ahead: null,
      landed: { commits: [], truncated: false, stale: false } });
    await render("remote-seat-test", "kimi-9");
    expect(host.textContent).toContain("kimi-9 has nothing landed since you last looked.");
    expect(host.querySelector('[data-landed]')).toBeNull();
  });
});

describe("flatChanges and groupChanges", () => {
  it("gives every changed path one row with the chip letter and the stage direction", () => {
    const rows = flatChanges(STATUS);
    expect(rows.map(r => [r.path, r.letter])).toEqual([
      ["bin/a.mjs", "M"], ["src/staged.ts", "M"], ["fresh.ts", "U"], ["src/c.ts", "M"],
    ]);
    expect(rows.find(r => r.path === "src/staged.ts")).toMatchObject({ staged: true, unstaged: false, conflict: false });
    expect(rows.find(r => r.path === "bin/a.mjs")).toMatchObject({ staged: false, unstaged: true });
    expect(rows.find(r => r.path === "fresh.ts")).toMatchObject({ staged: false, unstaged: true });
    expect(rows.find(r => r.path === "src/c.ts")).toMatchObject({ conflict: true, staged: false });
  });

  it("splits Staged from Changes, a path edited after staging sits in both, each with its own side's letter", () => {
    const groups = groupChanges([...STATUS, { path: "both.ts", x: "A", y: "M" }]);
    expect(groups.staged.map(r => [r.path, r.letter])).toEqual([["src/staged.ts", "M"], ["both.ts", "A"]]);
    expect(groups.changes.map(r => [r.path, r.letter])).toEqual([["bin/a.mjs", "M"], ["fresh.ts", "U"], ["src/c.ts", "M"], ["both.ts", "M"]]);
  });
});

describe("section persistence", () => {
  it("defaults open and stores the choice under trantor.v2.scm.<section>", () => {
    expect(readScmSectionOpen("changes")).toBe(true);
    writeScmSectionOpen("changes", false);
    expect(readScmSectionOpen("changes")).toBe(false);
    expect(readScmSectionOpen("files")).toBe(true);
  });

  it("a folded-by-default group stays folded until the operator opens it", () => {
    expect(readScmSectionOpen("commits", false)).toBe(false);
    writeScmSectionOpen("commits", true);
    expect(readScmSectionOpen("commits", false)).toBe(true);
  });

  it("remembers the Changes / Files view under trantor.v2.scm.view", () => {
    expect(readScmView()).toBe("changes");
    writeScmView("files");
    expect(localStorage.getItem(`${SCM_KEY_PREFIX}.view`)).toBe("files");
    expect(readScmView()).toBe("files");
  });

  it("keeps the landed reference per project and scope under trantor.v2.scm.landed (#14697)", () => {
    expect(readLandedSeen("trantor", null)).toBeNull();
    writeLandedSeen("trantor", null, "abc1234");
    expect(readLandedSeen("trantor", null)).toBe("abc1234");
    expect(readLandedSeen("trantor", "glm-5")).toBeNull();
    writeLandedSeen("trantor", "glm-5", "fedcba9");
    expect(readLandedSeen("trantor", "glm-5")).toBe("fedcba9");
    expect(readLandedSeen("other", null)).toBeNull();
  });
});

describe("the sidebar", () => {
  it("ignores timestamp-only updates while a clock sharing the same Git read still advances", async () => {
    function Watchers() {
      const sidebar = useScopeGit("trantor", null, "changes");
      const clock = useScopeGit("trantor", null);
      if (sidebar.state.kind !== "ok" || clock.state.kind !== "ok") return null;
      return <button onClick={sidebar.refresh}>{sidebar.state.snap.branch} {sidebar.state.snap.readAt} {clock.state.snap.readAt}</button>;
    }
    const now = vi.spyOn(Date, "now").mockReturnValue(100);
    try {
      await act(async () => { root.render(<Watchers />); });
      expect(host.textContent).toBe("seat/glm-5 100 100");
      now.mockReturnValue(200);
      await click(host.querySelector("button"));
      expect(host.textContent).toBe("seat/glm-5 100 200");
      panelReply = JSON.stringify({ ...PANEL, branch: "main" });
      now.mockReturnValue(300);
      await click(host.querySelector("button"));
      expect(host.textContent).toBe("main 300 300");
      expect(calls.filter(c => c.command === "git_panel")).toHaveLength(3);
    } finally { now.mockRestore(); }
  });

  it("is one header row: state dot, branch, and no uppercase title or section for the files", async () => {
    await render();
    const header = host.querySelector("header");
    expect(header?.textContent).toContain("seat/glm-5");
    expect(host.textContent).not.toContain("Source control");
    expect(host.querySelector("[data-state-dot]")).not.toBeNull();
    expect(sectionBody("changes")).not.toBeNull();
    expect(sectionBody("staged")).not.toBeNull();
    expect(host.querySelector('[role="tree"]')).toBeNull();
  });

  it("names the scope in a band with a way back, and only off the main checkout", async () => {
    await render();
    const pill = host.querySelector("[data-review-band]");
    expect(pill?.textContent).toContain("Reviewing glm-5's work");
    expect(host.querySelectorAll("[data-review-band]")).toHaveLength(1);
    await click([...host.querySelectorAll("button")].find(b => b.textContent?.startsWith("Back to my checkout")) ?? null);
    expect(picked).toEqual([null]);
    state = { kind: "ok", snap: CHECKOUT_SNAP };
    await render("trantor", null);
    expect(host.querySelector("[data-review-band]")).toBeNull();
    expect([...host.querySelectorAll("button")].find(b => b.textContent?.startsWith("Back to my checkout"))).toBeUndefined();
  });

  it("shows every changed file in its group: Staged first, then Changes with counts, each with a count in the header", async () => {
    await render();
    expect(sectionBody("staged")?.querySelector('[data-change="src/staged.ts"]')).not.toBeNull();
    for (const path of ["bin/a.mjs", "fresh.ts", "src/c.ts"]) {
      expect(sectionBody("changes")?.querySelector(`[data-change="${path}"]`)).not.toBeNull();
    }
    expect(host.querySelector('[data-change="bin/a.mjs"]')?.textContent).toContain("+4");
    expect(byLabel("Stage bin/a.mjs")).not.toBeNull();
    expect(byLabel("Unstage src/staged.ts")).not.toBeNull();
    expect(host.querySelector('[data-section="staged"] [data-count]')?.textContent).toBe("1");
    expect(host.querySelector('[data-section="changes"] [data-count]')?.textContent).toBe("3");
  });

  it("puts the file name first, the folder after it, and the status letter at the far right of a 24px row", async () => {
    await render();
    const row = host.querySelector('[data-change="bin/a.mjs"]');
    expect(row?.className).toContain("h-6");
    const text = row?.querySelector("button")?.textContent ?? "";
    expect(text.indexOf("a.mjs")).toBeLessThan(text.indexOf("bin"));
    expect(row?.lastElementChild?.textContent).toBe("M");
  });

  it("keeps the row actions in their own column, visible and keyboard reachable before hover", async () => {
    await render();
    const actions = host.querySelector('[data-change="bin/a.mjs"] [data-row-actions]');
    expect(actions?.className).not.toContain("invisible");
    expect(actions?.contains(byLabel("Stage bin/a.mjs"))).toBe(true);
  });

  it("keeps conflict actions protected and offers discard on a seat", async () => {
    await render();
    expect(byLabel("Stage src/c.ts")?.disabled).toBe(true);
    expect(byLabel("Stage src/c.ts")?.title).toContain("conflict record");
    expect(host.querySelector('[data-change="src/c.ts"] button[title="Resolve this conflict"]')).not.toBeNull();
    expect(byLabel("Discard bin/a.mjs")?.disabled).toBe(false);
    expect(byLabel("Discard src/c.ts")?.disabled).toBe(true);
  });

  it("confirms a discard by path before copying to Trash and restoring", async () => {
    await render();
    await click(byLabel("Discard bin/a.mjs"));
    expect(host.querySelector('[data-discard-confirm="bin/a.mjs"]')?.textContent).toContain("dated Trash folder");
    expect(calls.some(c => c.command === "git_discard")).toBe(false);
    await click(host.querySelector('[data-discard-confirm="bin/a.mjs"] button[data-variant="danger-confirm"]'));
    expect(calls.find(c => c.command === "git_discard")?.args).toEqual({ project: "trantor", agent: "glm-5", paths: ["bin/a.mjs"] });
  });

  it("keeps Discard all in the group's menu, disabled while a conflict is open", async () => {
    await render();
    expect([...host.querySelectorAll("button")].find(b => b.textContent === "Discard all")).toBeUndefined();
    await click(byLabel("More actions for Changes"));
    const item = [...host.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(b => b.textContent === "Discard all");
    expect(item?.getAttribute("aria-disabled")).toBe("true");
    expect(document.getElementById(item?.getAttribute("aria-describedby") ?? "")?.textContent).toContain("Resolve conflicts");
  });

  it("Discard all in the menu asks first, then discards the whole scope", async () => {
    state = { kind: "ok", snap: { ...SEAT_SNAP, status: STATUS.filter(e => e.path !== "src/c.ts") } };
    await render();
    await click(byLabel("More actions for Changes"));
    await click([...host.querySelectorAll('[role="menuitem"]')].find(b => b.textContent === "Discard all") ?? null);
    expect(host.querySelector('[data-discard-confirm="all"]')).not.toBeNull();
    expect(calls.some(c => c.command === "git_discard")).toBe(false);
    await click(host.querySelector('[data-discard-confirm="all"] button[data-variant="danger-confirm"]'));
    expect(calls.find(c => c.command === "git_discard")?.args).toEqual({ project: "trantor", agent: "glm-5" });
  });

  it("stages and unstages per row through the scope git bridge", async () => {
    await render();
    await click(byLabel("Stage bin/a.mjs"));
    expect(calls.find(c => c.command === "git_stage")?.args).toEqual({ project: "trantor", agent: "glm-5", paths: ["bin/a.mjs"], unstage: false });
    await click(byLabel("Unstage src/staged.ts"));
    expect(calls.filter(c => c.command === "git_stage")[1]?.args).toEqual({ project: "trantor", agent: "glm-5", paths: ["src/staged.ts"], unstage: true });
  });

  it("Stage all batches every non-conflicted change in one call, Unstage all the whole Staged group", async () => {
    await render();
    await click([...host.querySelectorAll("button")].find(b => b.textContent === "Stage all") ?? null);
    expect(calls.find(c => c.command === "git_stage")?.args).toEqual({ project: "trantor", agent: "glm-5", paths: ["bin/a.mjs", "fresh.ts"], unstage: false });
    await click([...host.querySelectorAll("button")].find(b => b.textContent === "Unstage all") ?? null);
    expect(calls.filter(c => c.command === "git_stage")[1]?.args).toEqual({ project: "trantor", agent: "glm-5", paths: ["src/staged.ts"], unstage: true });
  });

  it("hides the Staged group while nothing is staged", async () => {
    state = { kind: "ok", snap: { ...SEAT_SNAP, status: [{ path: "bin/a.mjs", x: " ", y: "M" }] } };
    await render();
    expect(host.querySelector('[data-section="staged"]')).toBeNull();
    expect(sectionBody("changes")).not.toBeNull();
  });

  it("commits through the bridge with the staged count", async () => {
    await render();
    await typeMessage("#14044 land it");
    await click([...host.querySelectorAll("button")].find(b => b.textContent?.includes("Commit 1 file")) ?? null);
    await flush();
    expect(calls.find(c => c.command === "git_commit")?.args).toEqual({ project: "trantor", agent: "glm-5", message: "#14044 land it" });
  });

  it("on the main checkout Developer mode offers discard and the commit button never names the branch", async () => {
    state = { kind: "ok", snap: CHECKOUT_SNAP };
    await render("trantor", null);
    const commit = [...host.querySelectorAll("button")].find(b => b.textContent?.includes("Commit 1 file"));
    expect(commit).toBeDefined();
    expect(commit?.textContent).not.toContain("main");
    expect(host.querySelector("[data-main-checkout]")).toBeNull();
    expect(byLabel("Discard bin/a.mjs")?.disabled).toBe(false);
  });

  it("collapses one group, remembers it across a remount, and reopens", async () => {
    await render();
    await openGroup("changes");
    expect(sectionBody("changes")).toBeNull();
    expect(sectionBody("staged")).not.toBeNull();
    expect(localStorage.getItem(`${SCM_KEY_PREFIX}.changes`)).toBe("false");
    await render();
    expect(sectionBody("changes")).toBeNull();
    await openGroup("changes");
    expect(sectionBody("changes")).not.toBeNull();
    expect(localStorage.getItem(`${SCM_KEY_PREFIX}.changes`)).toBe("true");
  });

  it("#18107: a direct agent opens Branches and seats and joins the count", async () => {
    const directAgents = [{ project: "trantor", agent: "codex", pid: 104, folder: "/Users/alice/3d/codex-yeva", started_ms: Date.now() - 60_000 }];
    await act(async () => {
      root.render(<ScmSidebar project="trantor" scope={null} scopeName="project checkout" state={state} seats={SEATS} directAgents={directAgents}
        onPickScope={() => {}} onMutated={() => {}} onOpenFile={() => {}} onOpenChange={() => {}} onOpenCommit={() => {}} />);
    });
    await flush(); await flush();
    expect(sectionBody("branches")).not.toBeNull();
    expect(host.querySelector('[data-section="branches"] [data-count]')?.textContent).toBe("4");
    expect(host.querySelector("[data-direct-agent]")).not.toBeNull();
  });

  it("#18107: a direct agent does not reopen a group the operator closed by hand", async () => {
    localStorage.setItem("trantor.v2.scm.branches", "false");
    const directAgents = [{ project: "trantor", agent: "codex", pid: 104, folder: "/Users/alice/3d/codex-yeva", started_ms: Date.now() - 60_000 }];
    await act(async () => {
      root.render(<ScmSidebar project="trantor" scope={null} scopeName="project checkout" state={state} seats={SEATS} directAgents={directAgents}
        onPickScope={() => {}} onMutated={() => {}} onOpenFile={() => {}} onOpenChange={() => {}} onOpenCommit={() => {}} />);
    });
    await flush(); await flush();
    expect(sectionBody("branches")).toBeNull();
  });

  it("a changed file, a commit and a file each reach the host", async () => {
    await render();
    await click(host.querySelector('button[title="Show the diff for bin/a.mjs"]'));
    expect(opened.change).toEqual(["bin/a.mjs"]);
    await openGroup("commits");
    await click(host.querySelector('[data-sha="abc1234def"]'));
    expect(opened.commit).toEqual([{ sha: "abc1234def" }]);
    await showFiles();
    await flush();
    await click(host.querySelector('[role="treeitem"][data-path="README.md"]'));
    expect(opened.file).toEqual(["README.md"]);
  });

  it("empty git data says so instead of stub sections", async () => {
    state = { kind: "ok", snap: { ...SEAT_SNAP, status: [], counts: [], log: [] } };
    await render();
    expect(host.textContent).toContain("Nothing to commit");
    expect(host.querySelector('[data-section="changes"]')).toBeNull();
    await openGroup("commits");
    await openGroup("stashes");
    expect(sectionBody("commits")?.textContent).toContain("No commits yet.");
    expect([...host.querySelectorAll("button")].find(b => b.textContent === "Stage all")).toBeUndefined();
    expect(host.textContent).toContain("No stashes.");
    for (const stub of ["Graph", "Pull requests"]) expect(host.textContent).not.toContain(stub);
  });

  it("waits while git loads and surfaces an error without sections crashing", async () => {
    state = { kind: "loading" };
    await render();
    // The shared LoadingState stays quiet for its first second so a fast read never flashes; it is busy meanwhile.
    expect(host.querySelector('[aria-busy="true"]')).not.toBeNull();
    await act(async () => { await new Promise(r => setTimeout(r, 1200)); });
    expect(host.textContent).toContain("Reading git");
    state = { kind: "error", reason: "git is not reachable" };
    await render();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("git is not reachable");
  });

  it("marks the row of the change the host is showing as selected", async () => {
    await render("trantor", "glm-5", "bin/a.mjs");
    expect(host.querySelector('[data-change="bin/a.mjs"]')?.getAttribute("data-selected")).toBe("true");
    expect(host.querySelector('[data-change="fresh.ts"]')?.hasAttribute("data-selected")).toBe(false);
  });
});

describe("the Changes / Files switch (#14344)", () => {
  it("starts on Changes, switches to a full-height Files view with its toolbar in the header, and remembers it", async () => {
    await render();
    const switcher = host.querySelector('[role="group"][aria-label="Source control view"]');
    expect(switcher?.querySelector('button[aria-pressed="true"]')?.textContent).toBe("Changes");
    expect(host.querySelector('[role="tree"]')).toBeNull();
    await showFiles();
    await flush();
    expect(host.querySelector('[role="tree"]')).not.toBeNull();
    expect(sectionBody("changes")).toBeNull();
    expect(host.querySelector("[data-files-toolbar]")?.contains(byLabel("New file"))).toBe(true);
    expect(localStorage.getItem(`${SCM_KEY_PREFIX}.view`)).toBe("files");
    await render();
    expect(host.querySelector('[role="tree"]')).not.toBeNull();
  });

  it("marks the open file's row selected in the tree, with the status letter at the right", async () => {
    await render("trantor", "glm-5", "README.md");
    await showFiles();
    await flush();
    const row = host.querySelector('[role="treeitem"][data-path="README.md"]');
    expect(row?.getAttribute("data-selected")).toBe("true");
    expect(row?.className).toContain("h-6");
    expect(row?.lastElementChild?.getAttribute("data-letter")).toBe("M");
  });
});

describe("create in the main checkout stays in Changes (#14639)", () => {
  const press = (el: Element | null, k: string) => act(async () => { el?.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true })); });

  it("a newly created file shows untracked with the Stage chip, and nothing is committed for it", async () => {
    // the real host wiring: the sidebar's state comes from the shared scope read, so the
    // Explorer's own refresh after the op reaches Changes without anyone re-rendering by hand
    function Host() {
      const { state: live } = useScopeGit("trantor", null);
      return <ScmSidebar project="trantor" scope={null} scopeName="project checkout" state={live} seats={SEATS}
        onPickScope={() => undefined} onMutated={() => undefined}
        onOpenFile={() => undefined} onOpenChange={() => undefined} onOpenCommit={() => undefined} />;
    }
    await act(async () => { root.render(<Host />); });
    await flush(); await flush();
    await showFiles();
    await flush();
    await click(host.querySelector('button[aria-label="New file"]'));
    const input = host.querySelector<HTMLInputElement>('input[aria-label="file name"]');
    if (!input) throw new Error("no name input");
    input.value = "src/drill.txt";
    await press(input, "Enter");
    await flush(); await flush();
    // the op touched the disk only: no stage, no commit
    expect(calls.find(c => c.command === "create_file")?.args).toMatchObject({ project: "trantor", path: "src/drill.txt", seat: null });
    expect(calls.find(c => c.command === "git_commit")).toBeUndefined();
    expect(calls.find(c => c.command === "git_stage")).toBeUndefined();
    await click([...host.querySelectorAll("button")].find(b => b.textContent === "Changes") ?? null);
    await flush();
    const row = host.querySelector('[data-change="src/drill.txt"]');
    expect(row).not.toBeNull();
    // the end block holds the Stage chip then the letter, which stays the far-right element
    expect(row?.lastElementChild?.lastElementChild?.textContent).toBe("U");
    const chip = row?.querySelector<HTMLButtonElement>("button[data-stage]");
    expect(chip?.textContent).toBe("Stage");
    expect(chip?.title).toBe("Stage this new file");
  });
});

describe("what needs you comes first (#14344)", () => {
  const READY = { path: "/repo/.claude/worktrees/agent-a3b04308faa", branch: "wt", head: "a", locked: false, kind: "agent", last_activity: Math.floor(Date.now() / 1000) - 3600, changed: 3, ahead: 1, files: [] };

  it("says files are in conflict and Resolve opens the first one in the merge view", async () => {
    await render();
    const note = host.querySelector('[data-note="conflicts"]');
    expect(note?.textContent).toContain("1 file is in conflict");
    await click(note?.querySelector("button") ?? null);
    expect(conflicts).toEqual(["src/c.ts"]);
  });

  it("offers no note while nothing is in conflict and no agent has work waiting", async () => {
    state = { kind: "ok", snap: { ...SEAT_SNAP, status: [{ path: "bin/a.mjs", x: " ", y: "M" }] } };
    await render();
    expect(host.querySelector("[role=note]")).toBeNull();
  });

  it("names an agent whose finished work waits in its worktree, and Review reads that worktree", async () => {
    worktreeReply = [READY];
    state = { kind: "ok", snap: CHECKOUT_SNAP };
    await render("trantor", null);
    const note = host.querySelector('[data-note="ready"]');
    expect(note?.textContent).toContain("agent a3b0430 has 3 files ready in its worktree");
    await click([...note?.querySelectorAll("button") ?? []].find(b => b.textContent === "Review") ?? null);
    expect(picked).toEqual(["wt:/repo/.claude/worktrees/agent-a3b04308faa"]);
  });

  it("does not nag about a worktree that is still working", async () => {
    worktreeReply = [{ ...READY, locked: true }];
    state = { kind: "ok", snap: CHECKOUT_SNAP };
    await render("trantor", null);
    expect(host.querySelector('[data-note="ready"]')).toBeNull();
  });
});

describe("ahead/behind beside the branch (#14047)", () => {
  it("shows arrows in accent when ahead, and says the upstream or the unlanded rule in the tooltip", async () => {
    await render();
    const ahead = host.querySelector("[data-ahead]");
    expect(ahead?.textContent).toBe("↑2");
    expect(ahead?.getAttribute("title")).toBe("no upstream: ahead counts unlanded work against main");
    expect(host.querySelector("[data-state-dot]")?.getAttribute("data-tone")).toBe("accent");
  });

  it("shows nothing when in sync, the dot goes ok and its tooltip says in sync with the upstream", async () => {
    state = { kind: "ok", snap: CHECKOUT_SNAP };
    await render("trantor", null);
    expect(host.querySelector("[data-ahead]")).toBeNull();
    expect(host.querySelector("[data-state-dot]")?.getAttribute("data-tone")).toBe("ok");
    expect(host.querySelector("[data-state-dot]")?.getAttribute("title")).toBe("in sync with origin/main");
  });

  it("shows both arrows with an upstream and warns when behind", async () => {
    state = { kind: "ok", snap: { ...CHECKOUT_SNAP, ahead: 2, behind: 1 } };
    await render("trantor", null);
    expect(host.querySelector("[data-ahead]")?.textContent).toBe("↑2 ↓1");
    expect(host.querySelector("[data-ahead]")?.getAttribute("title")).toContain("origin/main");
    expect(host.querySelector("[data-state-dot]")?.getAttribute("data-tone")).toBe("warn");
  });

  it("says nothing while git is still loading", async () => {
    state = { kind: "loading" };
    await render();
    expect(host.querySelector("[data-ahead]")).toBeNull();
  });
});

describe("Fetch (#14056)", () => {
  it("spins, fetches the current scope, refreshes counts and remembers the fetch time", async () => {
    let finish: () => void = () => undefined;
    fetchReply = () => new Promise<void>(resolve => { finish = resolve; });
    await render("fetch-success");
    const button = byLabel("Fetch from origin");
    await click(button);
    expect(button?.disabled).toBe(true);
    expect(button?.querySelector("svg")?.getAttribute("class")).toContain("animate-spin");
    await act(async () => { finish(); });
    await flush();
    expect(calls.find(c => c.command === "git_fetch")?.args).toEqual({ project: "fetch-success", agent: "glm-5" });
    expect(mutations).toBe(1);
    expect(button?.disabled).toBe(false);
    expect(host.querySelector("[data-ahead]")?.getAttribute("title")).toContain("fetched 1m ago");
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it("shows a plain git failure and leaves the counts and fetch time alone", async () => {
    fetchReply = () => { throw new Error("fatal: Remote is unavailable\nDiagnostic detail"); };
    await render("fetch-error");
    await click(byLabel("Fetch from origin"));
    await flush();
    const failure = host.querySelector('[role="alert"]')?.textContent;
    expect(failure).toContain("Fetch failed");
    expect(failure).toContain("Remote is unavailable");
    expect(failure).not.toContain("Diagnostic detail");
    expect(host.querySelector("[data-ahead]")?.textContent).toBe("↑2");
    expect(host.querySelector("[data-ahead]")?.getAttribute("title")).not.toContain("fetched");
    expect(mutations).toBe(0);
  });
});

describe("Stashes (#14099)", () => {
  it("saves with a message and pops the selected stash through the scoped bridge", async () => {
    stashReply = JSON.stringify([{ name: "stash@{0}", sha: "abcdef123456", created_at: 1_700_000_000, message: "work in progress" }]);
    await render();
    await openGroup("stashes");
    expect(host.querySelector('[data-stash="stash@{0}"]')?.textContent).toContain("work in progress");
    const input = host.querySelector<HTMLInputElement>("#v2-stash-message");
    await act(async () => {
      if (!input) return;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "new stash");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click([...host.querySelectorAll("button")].find(b => b.textContent === "Stash") ?? null);
    await flush();
    expect(calls.find(c => c.command === "git_stash_save")?.args).toEqual({ project: "trantor", agent: "glm-5", message: "new stash" });
    await click([...host.querySelectorAll("button")].find(b => b.textContent === "Pop") ?? null);
    await flush();
    expect(calls.find(c => c.command === "git_stash_change")?.args).toEqual({ project: "trantor", agent: "glm-5", reference: "stash@{0}", action: "pop" });
  });
});

describe("Branches and seats (#14047)", () => {
  it("comes after Recent commits, folded, with the row count in the header", async () => {
    await render();
    expect([...host.querySelectorAll("section")].map(s => s.getAttribute("data-section")))
      .toEqual(["staged", "changes", "commits", "stashes", "branches"]);
    expect(sectionBody("branches")).toBeNull();
    const badge = host.querySelector('section[data-section="branches"] [data-count]');
    expect(badge?.textContent).toBe("3");
  });

  it("lists the main checkout and every seat, current row marked, remote seat selectable without status", async () => {
    await render();
    await openGroup("branches");
    expect(host.querySelector('button[data-scope-row="main"]')?.textContent).toContain("main checkout");
    expect(host.querySelector('button[data-scope-row="glm-5"]')?.getAttribute("aria-pressed")).toBe("true");
    expect(host.querySelector('button[data-scope-row="main"]')?.getAttribute("aria-pressed")).toBe("false");
    const kimi = host.querySelector<HTMLButtonElement>('button[data-scope-row="kimi-9"]');
    expect(kimi?.disabled).toBe(false);
    expect(kimi?.title).toContain("Landed history");
  });

  it("a row click re-scopes the sidebar: the seat, then back to the checkout", async () => {
    await render();
    await openGroup("branches");
    await click(host.querySelector('button[data-scope-row="glm-5"]'));
    await click(host.querySelector('button[data-scope-row="main"]'));
    expect(picked).toEqual(["glm-5", null]);
  });
});

describe("one scroller, history folded (#14344)", () => {
  it("scrolls the whole column in one place; no group body scrolls inside itself", async () => {
    await render();
    const scrollers = host.querySelectorAll('[class*="overflow-y-auto"]');
    expect(host.querySelectorAll("[data-scm-scroller]")).toHaveLength(1);
    expect(host.querySelector("[data-scm-scroller]")?.className).toContain("overflow-y-auto");
    for (const el of scrollers) expect(el.hasAttribute("data-section-body")).toBe(false);
  });

  it("folds Recent commits, Stashes and Branches and seats by default and keeps the work groups open", async () => {
    await render();
    for (const open of ["staged", "changes"]) expect(sectionBody(open)).not.toBeNull();
    for (const folded of ["commits", "stashes", "branches"]) {
      expect(host.querySelector(`button[data-section-toggle="${folded}"]`)?.getAttribute("aria-expanded")).toBe("false");
      expect(sectionBody(folded)).toBeNull();
    }
  });

  it("opens a folded group inline and remembers it", async () => {
    await render();
    await openGroup("commits");
    expect(sectionBody("commits")?.querySelectorAll("[data-sha]")).toHaveLength(2);
    expect(localStorage.getItem(`${SCM_KEY_PREFIX}.commits`)).toBe("true");
    await render();
    expect(sectionBody("commits")).not.toBeNull();
  });

  it("the header row reads as a control: caret, count, aria-expanded, Show/Hide title, 28px", async () => {
    await render();
    await openGroup("commits");
    const toggle = host.querySelector<HTMLButtonElement>('button[data-section-toggle="commits"]');
    expect(toggle?.getAttribute("aria-expanded")).toBe("true");
    expect(toggle?.title).toBe("Hide Recent commits");
    expect(toggle?.querySelector("svg")?.getAttribute("style")).toContain("rotate(90deg)");
    expect(toggle?.querySelector("[data-count]")?.textContent).toBe("2");
    expect(toggle?.parentElement?.className).toContain("min-h-7");
    await click(toggle);
    const collapsed = host.querySelector<HTMLButtonElement>('button[data-section-toggle="commits"]');
    expect(collapsed?.getAttribute("aria-expanded")).toBe("false");
    expect(collapsed?.title).toBe("Show Recent commits");
  });
});

describe("Controls a developer expects (#14268)", () => {
  const stash = [{ name: "stash@{0}", sha: "abcdef123456", created_at: 1_700_000_000, message: "wip" }];
  const dropButton = () => host.querySelector<HTMLButtonElement>('button[aria-label="Drop stash@{0}"]');
  const confirmBox = () => host.querySelector("[data-stash-drop-confirm]");

  it("asks before dropping a stash, and Cancel keeps it", async () => {
    stashReply = JSON.stringify(stash);
    await render();
    await openGroup("stashes");
    await click(dropButton());
    expect(confirmBox()?.textContent).toContain("stash@{0}");
    expect(calls.find(c => c.command === "git_stash_change")).toBeUndefined();
    await click([...confirmBox()?.querySelectorAll("button") ?? []].find(b => b.textContent === "Cancel") ?? null);
    expect(confirmBox()).toBeNull();
    expect(calls.find(c => c.command === "git_stash_change")).toBeUndefined();
  });

  it("drops only after the confirm click, and Escape closes the question", async () => {
    stashReply = JSON.stringify(stash);
    await render();
    await openGroup("stashes");
    await click(dropButton());
    await key(document.body, "Escape");
    expect(confirmBox()).toBeNull();
    await click(dropButton());
    await click([...confirmBox()?.querySelectorAll("button") ?? []].find(b => b.textContent === "Drop stash@{0}") ?? null);
    await flush();
    expect(calls.find(c => c.command === "git_stash_change")?.args).toMatchObject({ reference: "stash@{0}", action: "drop" });
  });

  it("Enter in the stash message box stashes", async () => {
    await render();
    await openGroup("stashes");
    const input = host.querySelector<HTMLInputElement>("#v2-stash-message");
    await act(async () => {
      if (!input) return;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "from keyboard");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await key(input, "Enter");
    await flush();
    expect(calls.find(c => c.command === "git_stash_save")?.args).toMatchObject({ message: "from keyboard" });
  });

  it("Space on a change row stages it, and Space on a staged row unstages it", async () => {
    await render();
    await key(host.querySelector('[data-change="bin/a.mjs"] button'), " ");
    await flush();
    expect(calls.filter(c => c.command === "git_stage").pop()?.args).toMatchObject({ paths: ["bin/a.mjs"], unstage: false });
    await key(host.querySelector('[data-change="src/staged.ts"] button'), " ");
    await flush();
    expect(calls.filter(c => c.command === "git_stage").pop()?.args).toMatchObject({ paths: ["src/staged.ts"], unstage: true });
  });

  it("Space on a conflicted row stages nothing", async () => {
    await render();
    await key(host.querySelector('[data-change="src/c.ts"] button'), " ");
    await flush();
    expect(calls.find(c => c.command === "git_stage")).toBeUndefined();
  });

  it("Delete on a change row asks to discard it, and discards nothing until confirmed", async () => {
    await render();
    await key(host.querySelector('[data-change="bin/a.mjs"] button'), "Delete");
    expect(host.querySelector('[data-discard-confirm="bin/a.mjs"]')).not.toBeNull();
    expect(calls.find(c => c.command === "git_discard")).toBeUndefined();
  });

  it("Delete on a conflicted row discards nothing and asks nothing", async () => {
    await render();
    await key(host.querySelector('[data-change="src/c.ts"] button'), "Delete");
    expect(host.querySelector("[data-discard-confirm]")).toBeNull();
  });

  it("Escape closes the discard question without discarding", async () => {
    await render();
    await click(byLabel("Discard bin/a.mjs"));
    expect(host.querySelector("[data-discard-confirm]")).not.toBeNull();
    await key(document.body, "Escape");
    expect(host.querySelector("[data-discard-confirm]")).toBeNull();
    expect(calls.find(c => c.command === "git_discard")).toBeUndefined();
  });

  it("Cmd+Enter in the commit box commits the staged files", async () => {
    await render();
    await typeMessage("keyboard commit");
    await key(host.querySelector("#v2-commit-msg"), "Enter");
    expect(calls.find(c => c.command === "git_commit")).toBeUndefined();
    await act(async () => { host.querySelector("#v2-commit-msg")?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true })); });
    await flush();
    expect(calls.find(c => c.command === "git_commit")?.args).toMatchObject({ message: "keyboard commit" });
  });
});

describe("Landed (#14697, #14721)", () => {
  it("renders nothing extra while nothing landed", async () => {
    state = { kind: "ok", snap: { ...SEAT_SNAP, landed: [] } };
    await render();
    expect(host.querySelector('[data-section="landed"]')).toBeNull();
    expect(host.textContent).not.toContain("Mark seen");
    state = { kind: "ok", snap: SEAT_SNAP };
    await render();
    expect(host.querySelector('[data-section="landed"]')).toBeNull();
  });

  it("leads Changes with one calm row per landed commit: sha, subject, file count and summed counts, files folded", async () => {
    state = { kind: "ok", snap: { ...SEAT_SNAP, landed: LANDED } };
    await render();
    expect([...host.querySelectorAll("section")].map(s => s.getAttribute("data-section")))
      .toEqual(["landed", "staged", "changes", "commits", "stashes", "branches"]);
    const merge = host.querySelector('[data-landed="m1e2d3c4"]');
    expect(merge?.getAttribute("data-expanded")).toBeNull();
    expect(merge?.querySelector('[data-sha="m1e2d3c4"]')?.textContent).toContain("Merge seat/glm-5 into wave7");
    expect(merge?.querySelector("[data-merge]")?.textContent).toBe("merge");
    expect(merge?.querySelector("[data-landed-count]")?.textContent).toBe("2 files");
    expect(merge?.querySelector('[data-sha="m1e2d3c4"]')?.textContent).toContain("+64");
    expect(merge?.querySelector('[data-sha="m1e2d3c4"]')?.textContent).toContain("−1");
    expect(merge?.querySelector("[data-landed-file]")).toBeNull();
    const plain = host.querySelector('[data-landed="bb9876a"]');
    expect(plain?.querySelector("[data-merge]")).toBeNull();
    expect(plain?.querySelector("[data-landed-count]")?.textContent).toBe("1 file");
    expect(host.querySelector('section[data-section="landed"] [data-count]')?.textContent).toBe("2");
  });

  it("a click expands a commit to its files, a landed file opens its diff, the hover action opens the commit", async () => {
    state = { kind: "ok", snap: { ...SEAT_SNAP, landed: LANDED } };
    await render();
    await click(host.querySelector('[data-landed="m1e2d3c4"] [data-sha="m1e2d3c4"]'));
    const merge = host.querySelector('[data-landed="m1e2d3c4"]');
    expect(merge?.getAttribute("data-expanded")).toBe("true");
    expect(merge?.querySelector('[data-landed-file="desktop/src-tauri/src/lib.rs"]')?.parentElement?.lastElementChild?.textContent).toBe("M");
    expect(merge?.querySelector('[data-landed-file="src/v2/ui/LandedSection.tsx"]')?.textContent).toContain("+60");
    await click(host.querySelector('[data-landed="bb9876a"] [data-sha="bb9876a"]'));
    await click(host.querySelector('button[data-landed-file="src/v2/ui/LandedSection.tsx"]'));
    await click(host.querySelector('button[data-landed-file="bin/a.mjs"]'));
    await click(host.querySelector('[data-landed="m1e2d3c4"] [data-open-commit]'));
    await click(host.querySelector('[data-landed="m1e2d3c4"] [data-sha="m1e2d3c4"]'));
    expect(host.querySelector('[data-landed="m1e2d3c4"] [data-landed-file]')).toBeNull();
    expect(host.querySelector('[data-landed="bb9876a"] [data-landed-file]')).not.toBeNull();
    expect(opened.commit).toEqual([
      { sha: "m1e2d3c4", path: "src/v2/ui/LandedSection.tsx" },
      { sha: "bb9876a", path: "bin/a.mjs" },
      { sha: "m1e2d3c4" },
    ]);
  });

  it("caps the group at the newest five behind an N more row that reveals the rest (#14721)", async () => {
    state = { kind: "ok", snap: { ...SEAT_SNAP, landed: SEVEN_LANDED } };
    await render();
    expect(host.querySelectorAll("[data-landed]").length).toBe(5);
    expect(host.querySelector('[data-landed="m000000"]')).not.toBeNull();
    expect(host.querySelector('[data-landed="m000004"]')).not.toBeNull();
    expect(host.querySelector('[data-landed="m000005"]')).toBeNull();
    expect(host.querySelector("[data-landed-file]")).toBeNull();
    expect(host.querySelector("section[data-section=landed] [data-count]")?.textContent).toBe("7");
    expect(host.querySelector("[data-landed-rest]")?.textContent).toBe("2 more");
    await click(host.querySelector("button[data-landed-rest]"));
    expect(host.querySelectorAll("[data-landed]").length).toBe(7);
    expect(host.querySelector('[data-landed="m000005"]')?.textContent).toContain("Merge seat/5 into wave7");
    expect(host.querySelector('[data-landed="m000006"] [data-landed-count]')?.textContent).toBe("1 file");
  });

  it("only a successful displayed main Changes read establishes its window", async () => {
    state = { kind: "loading" };
    await render("displayed-main-window");
    expect(readLandedSeen("displayed-main-window", null)).toBeNull();
    state = { kind: "ok", snap: CHECKOUT_SNAP };
    await render("displayed-main-window");
    expect(readLandedSeen("displayed-main-window", null)).toBe(CHECKOUT_SNAP.log[0].sha);
  });

  it("Mark seen records the newest displayed landing, even when HEAD is newer", async () => {
    state = { kind: "ok", snap: { ...SEAT_SNAP, landed: LANDED } };
    await render();
    await click([...host.querySelectorAll("button")].find(b => b.textContent === "Mark seen") ?? null);
    expect(readLandedSeen("trantor", "glm-5")).toBe(LANDED[0].sha);
    expect(mutations).toBe(1);
  });

  it("a landed file's folder wears a calm dot in Files; an uncommitted mark outranks it", async () => {
    // the tree reads the shared store, not the injected state: the panel's own reply carries landed
    filesReply = JSON.stringify([{ name: "src", path: "src", dir: true, status: "" }, { name: "README.md", path: "README.md", dir: false, status: "M" }]);
    panelReply = JSON.stringify({ ...PANEL, status: STATUS.filter(e => !e.path.startsWith("src/")), landed: { commits: LANDED, truncated: false, stale: false } });
    function Host() {
      const { state: live } = useScopeGit("trantor", "glm-5");
      return <ScmSidebar project="trantor" scope="glm-5" scopeName="glm-5" state={live} seats={SEATS}
        onPickScope={() => undefined} onMutated={() => undefined}
        onOpenFile={() => undefined} onOpenChange={() => undefined} onOpenCommit={() => undefined} />;
    }
    await act(async () => { root.render(<Host />); });
    await flush(); await flush();
    expect(host.querySelector('[data-section="landed"]')).not.toBeNull();
    await showFiles();
    await flush();
    expect(host.querySelector('[role="treeitem"][data-path="src"] [data-folder-dot]')?.getAttribute("data-folder-dot")).toBe("accent");
    // a fresh root re-subscribes: unmounting dropped the store entry, so it re-reads the conflicted status
    await act(async () => { root.unmount(); });
    panelReply = JSON.stringify({ ...PANEL, landed: { commits: LANDED, truncated: false, stale: false } });
    const second = document.createElement("div");
    document.body.append(second);
    const root2 = createRoot(second);
    await act(async () => { root2.render(<Host />); });
    await flush();
    expect(second.querySelector('[role="treeitem"][data-path="src"] [data-folder-dot]')?.getAttribute("data-folder-dot")).toBe("bad");
    await act(async () => { root2.unmount(); });
    second.remove();
  });
});

// #14730, "Sidebar per mode".
describe("the sidebar per mode (#14730)", () => {
  const commitBox = () => host.querySelector("#v2-commit-msg");
  const pendingReader = (counts: Record<string, number>): ReviewReader => ({
    // SAFETY: the sidebar reads only pendingCount from a review; the rest of SeatReview is unused here.
    review: async (_project, seat) => ({ pendingCount: counts[seat] ?? 0 }) as Awaited<ReturnType<ReviewReader["review"]>>,
  });

  it.each(["orchestrator", "mixed", "developer"])("stages, unstages and commits in the project checkout in %s", async mode => {
    localStorage.setItem("trantor.v2.mode", mode);
    state = { kind: "ok", snap: { ...CHECKOUT_SNAP, status: STATUS.filter(row => row.path !== "src/c.ts") } };
    await render("trantor", null);
    await click(byLabel("Stage bin/a.mjs"));
    await click(byLabel("Unstage src/staged.ts"));
    await click(host.querySelector("[data-stage]"));
    expect(calls.filter(c => c.command === "git_stage").map(c => c.args)).toEqual([
      { project: "trantor", scope: "project", paths: ["bin/a.mjs"], unstage: false },
      { project: "trantor", scope: "project", paths: ["src/staged.ts"], unstage: true },
      { project: "trantor", scope: "project", paths: ["fresh.ts"], unstage: false },
    ]);
    await typeMessage("Commit staged files");
    await click(host.querySelector("[data-split-button] button"));
    expect(calls.filter(c => c.command === "git_commit").map(c => c.args)).toEqual([
      { project: "trantor", scope: "project", message: "Commit staged files" },
    ]);
    expect(calls.some(c => c.command === "git_push")).toBe(false);
    expect(mutations).toBe(4);
  });

  it.each(["orchestrator", "mixed"])("keeps the checkout discard refusal visible in %s", async mode => {
    localStorage.setItem("trantor.v2.mode", mode);
    state = { kind: "ok", snap: CHECKOUT_SNAP };
    await render("trantor", null);
    const discard = byLabel("Discard bin/a.mjs");
    expect(discard?.disabled).toBe(true);
    expect(discard?.title).toContain("orchestrator");
    await click(discard);
    await key(host.querySelector('[data-change="bin/a.mjs"] button'), "Delete");
    expect(host.querySelector("[data-discard-confirm]")).toBeNull();
    expect(calls.some(c => c.command === "git_discard")).toBe(false);
    expect(byLabel("Stage src/c.ts")?.disabled).toBe(true);
    expect(byLabel("Stash bin/a.mjs")).toBeNull();
    expect(byLabel("Show hunks for bin/a.mjs")).toBeNull();
    expect(host.querySelector('[data-section="stashes"]')).toBeNull();
    await click(host.querySelector('button[title="Show the diff for bin/a.mjs"]'));
    expect(opened.change).toEqual(["bin/a.mjs"]);
  });

  it("Developer confirms discard for the checkout path and drops a pending confirmation across modes", async () => {
    state = { kind: "ok", snap: CHECKOUT_SNAP };
    await render("trantor", null);
    await click(byLabel("Discard bin/a.mjs"));
    expect(host.querySelector("[data-discard-confirm]")).toBeTruthy();
    for (const mode of ["mixed", "developer"]) {
      localStorage.setItem("trantor.v2.mode", mode);
      await render("trantor", null);
      expect(host.querySelector("[data-discard-confirm]")).toBeNull();
    }
    await click(byLabel("Discard bin/a.mjs"));
    expect(calls.some(c => c.command === "git_discard")).toBe(false);
    await click(host.querySelector('[data-discard-confirm] [data-variant="danger-confirm"]'));
    expect(calls.find(c => c.command === "git_discard")?.args).toEqual({ project: "trantor", scope: "project", paths: ["bin/a.mjs"] });
  });

  it("does not carry checkout drafts or discard requests across scopes", async () => {
    state = { kind: "ok", snap: CHECKOUT_SNAP };
    await render("trantor", null);
    await typeMessage("Main checkout draft");
    await click(byLabel("Discard bin/a.mjs"));
    state = { kind: "ok", snap: SEAT_SNAP };
    await render();
    expect(host.querySelector<HTMLInputElement>("#v2-commit-msg")?.value).toBe("");
    expect(host.querySelector("[data-discard-confirm]")).toBeNull();
    const scope = "wt:/repo/agent";
    state = { kind: "ok", snap: { ...SEAT_SNAP, scope } };
    await render("trantor", scope);
    expect(commitBox()).toBeNull();
    expect(byLabel("Stage bin/a.mjs")).toBeNull();
    expect(byLabel("Discard bin/a.mjs")).toBeNull();
    expect(host.querySelector("[data-stage]")).toBeNull();
  });

  // #14728: a Settings override that makes a mode click-only must leave the operator a way to land.
  const policyClient = (mode: "orchestrator" | "mixed", landOverride: "click" | "auto") => {
    const body = { mode, overrides: { [mode]: { land: landOverride } }, effective: { land: landOverride, push: mode === "orchestrator" ? "autonomy" : "click", integrate: mode === "orchestrator" ? "auto" : "review" }, revision: 1, updatedBy: "test" } as const;
    const client: Partial<Parameters<typeof putGitPolicyMode>[0]> = { gitPolicy: async () => body, gitPolicyPut: async () => body };
    // SAFETY: the sidebar only calls the two git-policy routes, answered with the body the real hub sends.
    return client as Parameters<typeof putGitPolicyMode>[0];
  };
  const landClient = { gitPolicy: async () => { throw new Error("not read in this test"); }, review: async () => null };
  const renderLand = async () => {
    state = { kind: "ok", snap: CHECKOUT_SNAP };
    await act(async () => {
      root.render(<ScmSidebar project="trantor" scope={null} scopeName="project checkout" state={state} seats={SEATS}
        onPickScope={() => undefined} onMutated={() => undefined} selectedPath={null} onOpenFile={() => undefined}
        onOpenChange={() => undefined} onOpenCommit={() => undefined} onOpenConflict={() => undefined} landClient={landClient} />);
    });
    await flush(); await flush();
    if (!sectionBody("branches")) await openGroup("branches");
  };

  it("Orchestrator offers Land per seat only once the hub confirms a click-only land override", async () => {
    localStorage.setItem("trantor.v2.mode", "orchestrator");
    await putGitPolicyMode(policyClient("orchestrator", "auto"), "trantor", "orchestrator");
    await renderLand();
    expect(host.querySelector('[data-land="glm-5"]')).toBeNull();
    await putGitPolicyMode(policyClient("orchestrator", "click"), "trantor", "orchestrator");
    await renderLand();
    expect(host.querySelector('[data-land="glm-5"]')).not.toBeNull();
    expect(host.querySelector("[data-git-bar]")).toBeNull();
    await putGitPolicyMode(policyClient("orchestrator", "auto"), "trantor", "orchestrator");
  });

  it("Mixed with a click-only land override offers Land too, without the manual git bar", async () => {
    localStorage.setItem("trantor.v2.mode", "mixed");
    await putGitPolicyMode(policyClient("mixed", "click"), "trantor", "mixed");
    await renderLand();
    expect(host.querySelector('[data-land="glm-5"]')).not.toBeNull();
    expect(host.querySelector("[data-git-bar]")).toBeNull();
    await putGitPolicyMode(policyClient("mixed", "auto"), "trantor", "mixed");
  });

  it("Mixed puts the seats with pending hunks first, most pending first, and a row opens that seat", async () => {
    localStorage.setItem("trantor.v2.mode", "mixed");
    reviewReader = pendingReader(Object.fromEntries(SEATS.filter(s => s.hasWorktree).map((s, i) => [s.seat, i + 1])));
    state = { kind: "ok", snap: CHECKOUT_SNAP };
    await render("trantor", null);
    await flush();
    const rows = [...host.querySelectorAll("[data-review-row]")].map(el => el.getAttribute("data-review-row"));
    const expected = SEATS.filter(s => s.hasWorktree).map(s => s.seat).reverse();
    expect(rows).toEqual(expected);
    const firstSection = host.querySelector("[data-section]")?.getAttribute("data-section");
    expect(firstSection).toBe("review");
    expect(commitBox()).toBeTruthy();
    await click(host.querySelector(`[data-review-row="${expected[0]}"]`));
    expect(picked).toEqual([expected[0]]);
  });

  it("Mixed shows no review group when nothing is pending, and Developer never reads reviews", async () => {
    state = { kind: "ok", snap: CHECKOUT_SNAP };
    localStorage.setItem("trantor.v2.mode", "mixed");
    reviewReader = pendingReader({});
    await render("trantor", null);
    expect(host.querySelector('[data-section="review"]')).toBeNull();
    localStorage.setItem("trantor.v2.mode", "developer");
    let reads = 0;
    reviewReader = { review: async () => { reads += 1; return null; } };
    await render("trantor", null);
    expect(reads).toBe(0);
    expect(commitBox()).not.toBeNull();
  });

  it("the git bar (pull, push, branches) is Developer's alone, and only on the operator's checkout", async () => {
    state = { kind: "ok", snap: CHECKOUT_SNAP };
    await render("trantor", null);
    expect(host.querySelector("[data-git-bar]")).not.toBeNull();
    state = { kind: "ok", snap: SEAT_SNAP };
    await render("trantor", "glm-5");
    expect(host.querySelector("[data-git-bar]")).toBeNull();
    for (const mode of ["orchestrator", "mixed"]) {
      localStorage.setItem("trantor.v2.mode", mode);
      state = { kind: "ok", snap: CHECKOUT_SNAP };
      await render("trantor", null);
      expect(host.querySelector("[data-git-bar]")).toBeNull();
    }
  });
  it("Developer opens a row's hunks inline and stages one; the other modes offer no hunk control (Step 3)", async () => {
    await render();
    await click(byLabel("Show hunks for bin/a.mjs"));
    await flush();
    const stageHunk = host.querySelector<HTMLButtonElement>('[data-hunks="bin/a.mjs"] [data-hunk] button');
    expect(stageHunk?.textContent).toBe("Stage");
    await click(stageHunk);
    await flush();
    expect(calls.find(c => c.command === "git_apply_patch")?.args).toMatchObject({ project: "trantor", agent: "glm-5", path: "bin/a.mjs", action: "stage" });
    expect(mutations).toBeGreaterThan(0);
    for (const mode of ["orchestrator", "mixed"]) {
      localStorage.setItem("trantor.v2.mode", mode);
      await render();
      expect(commitBox()).toBeNull();
      expect(byLabel("Stage bin/a.mjs")).toBeNull();
      expect(byLabel("Show hunks for bin/a.mjs")).toBeNull();
      expect(byLabel("Stash bin/a.mjs")).toBeNull();
    }
  });

  it("Developer stashes one file instead of discarding it (Step 3)", async () => {
    await render();
    await click(byLabel("Stash bin/a.mjs"));
    expect(calls.find(c => c.command === "git_stash_save")?.args).toEqual({ project: "trantor", agent: "glm-5", message: "Stashed bin/a.mjs", paths: ["bin/a.mjs"] });
    expect(calls.some(c => c.command === "git_discard")).toBe(false);
  });
});

describe("history headers under the Files tree (#14058)", () => {
  it("keeps Recent commits and Branches and seats outside the tree's scroller, at the foot of the column", async () => {
    filesReply = JSON.stringify(Array.from({ length: 200 }, (_, i) => ({ name: `f${i}.ts`, path: `f${i}.ts`, dir: false, status: "" })));
    await render();
    await showFiles();
    await flush();
    const scroller = host.querySelector("[data-scm-scroller]");
    expect(scroller?.querySelector('[role="tree"]')).not.toBeNull();
    const history = host.querySelector("[data-scm-history]");
    expect(history?.className).toContain("shrink-0");
    for (const s of ["commits", "branches"]) {
      const section = host.querySelector(`section[data-section="${s}"]`);
      expect(history?.contains(section)).toBe(true);
      expect(scroller?.contains(section)).toBe(false);
    }
  });

  it("an open history group shares the space and scrolls inside itself; the Changes view keeps one scroller", async () => {
    await render();
    await showFiles();
    await flush();
    await openGroup("commits");
    expect(sectionBody("commits")?.className).toContain("overflow-y-auto");
    expect(host.querySelector('button[data-section-toggle="branches"]')).not.toBeNull();
    await click([...host.querySelectorAll("button")].find(b => b.textContent === "Changes") ?? null);
    expect(host.querySelector("[data-scm-history]")).toBeNull();
    expect(sectionBody("commits")?.className).not.toContain("overflow-y-auto");
  });
});

describe("a picked seat's scope sticks (#14047 drill, #14511)", () => {
  it("the host follows the pick to the seat: the sidebar reads the seat with its band and a one-click way back", async () => {
    state = { kind: "ok", snap: CHECKOUT_SNAP };
    let scope: string | null = null;
    const hostRender = () => act(async () => {
      root.render(<ScmSidebar project="trantor" scope={scope} scopeName={scope ?? "project checkout"} state={state} seats={SEATS}
        onPickScope={s => { picked.push(s); scope = s; state = { kind: "ok", snap: s ? SEAT_SNAP : CHECKOUT_SNAP }; }}
        onMutated={() => {}} onOpenFile={() => {}} onOpenChange={() => {}} onOpenCommit={() => {}} />);
    });
    await hostRender(); await flush();
    expect(host.querySelector("[data-review-band]")).toBeNull();
    await openGroup("branches");
    await click(host.querySelector('button[data-scope-row="glm-5"]'));
    await hostRender(); await flush();
    expect(picked).toEqual(["glm-5"]);
    expect(host.querySelector("[data-review-band]")?.textContent).toContain("glm-5's work");
    expect(host.querySelector("[data-review-band]")?.textContent).toContain("its own worktree");
    expect(host.querySelector('button[data-scope-row="glm-5"]')?.getAttribute("aria-pressed")).toBe("true");
    await click([...host.querySelectorAll("button")].find(b => b.textContent?.startsWith("Back to my checkout")) ?? null);
    await hostRender(); await flush();
    expect(picked).toEqual(["glm-5", null]);
    expect(host.querySelector("[data-review-band]")).toBeNull();
  });
});
