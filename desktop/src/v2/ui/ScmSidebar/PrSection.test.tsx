// @vitest-environment happy-dom
// #14731 drill: in Developer mode the branch's pull request shows beside the branch — Create PR
// opens one, its checks list, a failed check opens its log; other modes and non-GitHub checkouts
// show none of it. Fakes: the Tauri IPC and a per-test localStorage.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { ScmSidebar } from "./index";
import { saveMode } from "../../shell/shellMode";
import type { ScopeSnapshot } from "../../screens/Code/useScopeGit";
import type { CheckLog, PrCheck, PrStatus, PullRequest } from "../../screens/Code/prApi";

// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const LOG = [{ sha: "abc1234def", author: "glm-5", when: "2 hours ago", subject: "#14731 the GitHub controls" }];
const SNAPSHOT: ScopeSnapshot = {
  scope: null, branch: "seat/glm-5", upstream: null, remote: "origin", ahead: 2, behind: null,
  status: [], counts: [], log: LOG, seatBacked: false, readAt: Date.now(),
};
const PANEL = { branch: "seat/glm-5", upstream: null, remote: "origin", ahead: 2, behind: null, status: [], counts: [], log: LOG };
const PR: PullRequest = { number: 7, title: "#14731 the GitHub controls", state: "OPEN", isDraft: false, url: "https://github.com/owner/app/pull/7" };
const CHECKS: PrCheck[] = [
  { name: "Build", state: "green", url: "https://github.com/owner/app/actions/runs/11", databaseId: 11 },
  { name: "Lint", state: "red", url: "https://github.com/owner/app/actions/runs/12", databaseId: 12 },
];

type IpcArgs = { command: string; args: { project?: string; scope?: string; agent?: string; title?: string; databaseId?: number } };
let calls: IpcArgs[];
let statusReply: PrStatus;
let created = false;
let createReply: PullRequest | Error;
let logReply: CheckLog;
let mutations: number;
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  calls = [];
  created = false;
  statusReply = { branch: "seat/glm-5", repo: "owner/app", pr: PR, checks: CHECKS, hasRemote: true, ghMissing: false, ghError: null };
  createReply = PR;
  logReply = { log: "Lint step failed: exit 1", truncated: false };
  mutations = 0;
  const mem = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, v); },
    removeItem: (k: string) => { mem.delete(k); }, clear: () => mem.clear(), key: () => null, length: 0,
  });
  saveMode("developer");
  mockIPC((command, payload) => {
    // SAFETY: mockIPC types payload as unknown; these commands are invoked with an object of named args.
    const args = (payload ?? {}) as IpcArgs["args"];
    calls.push({ command, args });
    if (command === "git_panel") return JSON.stringify(PANEL);
    if (command === "gh_pr_status") return JSON.stringify(created ? { ...statusReply, pr: PR, checks: CHECKS } : statusReply);
    if (command === "gh_pr_create") {
      if (createReply instanceof Error) throw createReply;
      created = true;
      return JSON.stringify(createReply);
    }
    if (command === "gh_pr_check_log") return JSON.stringify(logReply);
    if (command === "project_files" || command === "git_stash_list" || command === "git_worktrees") return "[]";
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
const render = async () => {
  await act(async () => {
    root.render(<ScmSidebar project="trantor" scope={null} scopeName="project checkout"
      state={{ kind: "ok", snap: { ...SNAPSHOT, readAt: Date.now() } }} seats={[]}
      onPickScope={() => undefined} onMutated={() => { mutations += 1; }}
      onOpenFile={() => undefined} onOpenChange={() => undefined} onOpenCommit={() => undefined} />);
  });
  await flush(); await flush();
};
const click = (el: Element | null) => act(async () => { if (el instanceof HTMLElement) el.click(); });
const byText = (text: string) => [...host.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent?.includes(text)) ?? null;

describe("PrSection", () => {
  it("shows the branch's pull request and its checks in Developer mode", async () => {
    await render();
    expect(host.querySelector("[data-pr-section]")).not.toBeNull();
    expect(host.textContent).toContain("#7");
    expect(host.textContent).toContain("Open");
    expect(host.textContent).toContain("Build");
    expect(host.textContent).toContain("Lint");
    const first = calls.find(c => c.command === "gh_pr_status");
    expect(first?.args).toMatchObject({ project: "trantor", scope: "project" });
  });

  it("a failed check opens its log in a dialog; a passing check does not", async () => {
    await render();
    const logButton = [...host.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent === "Log") ?? null;
    expect(logButton).not.toBeNull();
    await click(logButton);
    const dialog = host.querySelector('[role="dialog"]');
    expect(dialog?.getAttribute("aria-label")).toBe("Log of Lint");
    expect(dialog?.textContent).toContain("Lint step failed: exit 1");
    expect(calls.find(c => c.command === "gh_pr_check_log")?.args).toMatchObject({ project: "trantor", scope: "project", databaseId: 12 });
    await click([...(dialog?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find(b => b.textContent === "Close") ?? null);
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    const openOnly = [...host.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent === "Open") ?? null;
    await click(openOnly);
    expect(host.querySelector('[role="dialog"]')).toBeNull();
  });

  it("Create PR pushes and opens the pull request, then shows it", async () => {
    statusReply = { branch: "seat/glm-5", repo: "owner/app", pr: null, checks: [], hasRemote: true, ghMissing: false, ghError: null };
    await render();
    const input = host.querySelector<HTMLInputElement>("#v2-pr-title");
    expect(input?.value).toBe("#14731 the GitHub controls");
    await click(byText("Create PR"));
    await flush();
    expect(calls.find(c => c.command === "gh_pr_create")?.args).toMatchObject({ project: "trantor", scope: "project", title: "#14731 the GitHub controls" });
    expect(mutations).toBeGreaterThan(0);
    expect(host.textContent).toContain("#7");
  });

  it("create failures surface gh's own error and keep the form", async () => {
    statusReply = { branch: "seat/glm-5", repo: "owner/app", pr: null, checks: [], hasRemote: true, ghMissing: false, ghError: null };
    createReply = new Error("gh pr create failed: no commits between main and seat/glm-5");
    await render();
    await click(byText("Create PR"));
    await flush();
    expect(host.querySelector('[data-pr-create] [role="alert"]')?.textContent).toContain("no commits between main");
    expect(host.querySelector("[data-pr-create]")).not.toBeNull();
  });

  it("Orchestrator mode and non-GitHub checkouts show none of it", async () => {
    saveMode("orchestrator");
    await render();
    expect(calls.find(c => c.command === "gh_pr_status")).toBeUndefined();
    expect(host.querySelector("[data-pr-section]")).toBeNull();
    saveMode("developer");
    statusReply = { branch: "seat/glm-5", repo: null, pr: null, checks: [], hasRemote: false, ghMissing: false, ghError: null };
    await render();
    expect(host.querySelector("[data-pr-section]")).toBeNull();
  });

  it("a missing gh says so instead of silently showing nothing", async () => {
    statusReply = { branch: "seat/glm-5", repo: "owner/app", pr: null, checks: [], hasRemote: true, ghMissing: true, ghError: null };
    await render();
    expect(host.querySelector("[data-pr-gh-missing]")?.textContent).toContain("gh) is not installed");
    expect(host.querySelector("[data-pr-create]")).toBeNull();
  });

  it("a gh failure is reported on the pull request line", async () => {
    statusReply = { branch: "seat/glm-5", repo: "owner/app", pr: null, checks: [], hasRemote: true, ghMissing: false, ghError: "gh: auth failure" };
    await render();
    expect(host.querySelector('[data-pr-section] [role="alert"]')?.textContent).toContain("gh: auth failure");
  });
});
