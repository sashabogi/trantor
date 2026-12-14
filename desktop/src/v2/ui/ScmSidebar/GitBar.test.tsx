// @vitest-environment happy-dom
// #14730 Step 2: the Developer git bar. Every action re-reads the checkout first and refuses when the
// branch, HEAD or changed files moved; a dirty switch asks bring or stash. Fakes: the Tauri IPC.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { checkoutMoved, GitBar, seenOf } from "./GitBar";

// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SNAP = {
  branch: "main", upstream: "origin/main", ahead: 1, behind: 2,
  status: [{ path: "a.ts", x: " ", y: "M" }],
  log: [{ sha: "head1", author: "op", when: "now", subject: "s" }],
};
type Args = { name?: string; dirty?: string; strategy?: string };
let calls: { command: string; args: Args }[];
let panel: typeof SNAP;
let switchReplies: string[];
let mutated: number;
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  calls = []; panel = SNAP; switchReplies = []; mutated = 0;
  const mem = new Map<string, string>([["trantor.v2.mode", "developer"]]);
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, v); },
    removeItem: (k: string) => { mem.delete(k); }, clear: () => mem.clear(), key: () => null, length: 0,
  });
  mockIPC((command, payload) => {
    // SAFETY: mockIPC types payload as unknown; these commands are invoked with an object of named args.
    calls.push({ command, args: (payload ?? {}) as Args });
    if (command === "git_panel") return JSON.stringify(panel);
    if (command === "git_pull") return JSON.stringify({ status: "pulled", reason: "" });
    if (command === "git_push") return "pushed";
    if (command === "git_branch_create") return null;
    if (command === "git_branch_switch") return switchReplies.shift() ?? JSON.stringify({ status: "done", reason: "", conflicts: [] });
    if (command === "git_branch_list") return JSON.stringify({ default_branch: "main", current: "main", branches: [
      { name: "main", sha: "1", committed_at: 0, ahead: 0, behind: 0, current: true, remote: false, worktree: null },
      { name: "feature", sha: "2", committed_at: 0, ahead: 0, behind: 0, current: false, remote: false, worktree: null },
      { name: "origin/x", sha: "3", committed_at: 0, ahead: 0, behind: 0, current: false, remote: true, worktree: null },
    ] });
    return null;
  });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  clearMocks();
  vi.unstubAllGlobals();
});

const flush = () => act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); await new Promise(r => setTimeout(r, 0)); });
const render = (overrides: Partial<Omit<typeof SNAP, "upstream">> & { upstream?: string | null } = {}) =>
  act(() => root.render(<GitBar project="p" scope={null} snap={{ ...SNAP, ...overrides }} onMutated={() => { mutated++; }} />));
const click = (selector: string) => act(() => {
  // SAFETY: each selector names a control the test rendered just before clicking it.
  (host.querySelector(selector) as HTMLElement).click();
});
const commands = () => calls.map(c => c.command);

describe("checkoutMoved", () => {
  const seen = seenOf(SNAP);
  it("holds when nothing moved, whatever the status order", () => {
    expect(checkoutMoved(seen, seenOf({ ...SNAP }))).toBeNull();
  });
  it("names a branch change, a HEAD move and a changed-files change", () => {
    expect(checkoutMoved(seen, seenOf({ ...SNAP, branch: "dev" }))).toMatch(/branch is now dev/);
    expect(checkoutMoved(seen, seenOf({ ...SNAP, log: [{ ...SNAP.log[0], sha: "head2" }] }))).toMatch(/HEAD moved/);
    expect(checkoutMoved(seen, seenOf({ ...SNAP, status: [] }))).toMatch(/changed files differ/);
  });
});

describe("the Developer git bar", () => {
  it("pull re-reads the checkout, then fast-forwards", async () => {
    render();
    click('[data-git-action="pull"]');
    await flush();
    expect(commands()).toEqual(["git_panel", "git_pull"]);
    expect(calls[1].args.strategy).toBe("ff");
    expect(mutated).toBe(1);
  });

  it("push refuses when HEAD moved since the operator looked, and pushes nothing", async () => {
    panel = { ...SNAP, log: [{ ...SNAP.log[0], sha: "other" }] };
    render();
    click('[data-git-action="push"]');
    await flush();
    expect(commands()).toEqual(["git_panel"]);
    expect(host.querySelector('[role="alert"]')?.textContent).toMatch(/changed since you looked.*HEAD moved/);
    expect(mutated).toBe(1);
  });

  it("shows the guard's mode refusal beside Push even after a git failure prefix", async () => {
    mockIPC(command => {
      if (command === "git_panel") return JSON.stringify(panel);
      if (command === "git_push") throw new Error("git push failed: rejected\nDeveloper mode: land from the sidebar (push)");
      return null;
    });
    render();
    click('[data-git-action="push"]');
    await flush();
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Developer mode: land from the sidebar (push)");
  });

  it("push goes through when the checkout is still what was shown", async () => {
    render();
    click('[data-git-action="push"]');
    await flush();
    expect(commands()).toEqual(["git_panel", "git_push"]);
  });

  it("new branch creates and switches to it, bringing the changes", async () => {
    render();
    click('[data-git-action="new-branch"]');
    // SAFETY: New branch was just clicked, so its name input is rendered.
    const input = host.querySelector("#v2-new-branch") as HTMLInputElement;
    act(() => {
      // SAFETY: React tracks the input's value through the native setter; set it there, then fire input.
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "topic");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    click('[data-git-action="create"]');
    await flush();
    expect(commands()).toEqual(["git_panel", "git_branch_create", "git_branch_switch"]);
    expect(calls[1].args.name).toBe("topic");
    expect(calls[2].args.dirty).toBe("bring");
  });

  it("switch lists local branches only, and a dirty answer asks bring or stash", async () => {
    switchReplies = [JSON.stringify({ status: "dirty", reason: "You have uncommitted changes.", conflicts: [] })];
    render();
    click('[data-git-action="switch"]');
    await flush();
    expect([...host.querySelectorAll("[data-switch-to]")].map(b => b.getAttribute("data-switch-to"))).toEqual(["feature"]);
    click('[data-switch-to="feature"]');
    await flush();
    expect(host.querySelector("[data-dirty-choice]")).not.toBeNull();
    click('[data-dirty="stash"]');
    await flush();
    const switches = calls.filter(c => c.command === "git_branch_switch").map(c => c.args.dirty);
    expect(switches).toEqual(["ask", "stash"]);
    expect(host.querySelector("[data-dirty-choice]")).toBeNull();
  });

  it("keeps a 2-column grid with no inline reason node when Push is disabled, exposing the reason via aria-describedby", () => {
    render({ ahead: 0, behind: 0 });
    const grid = host.querySelector("[data-git-actions]")!;
    expect(grid.className).toContain("grid");
    expect(grid.className).toContain("grid-cols-2");
    expect([...grid.children].map(el => el.tagName)).toEqual(["BUTTON", "BUTTON", "BUTTON", "BUTTON"]);
    expect([...grid.children].map(el => el.getAttribute("data-git-action"))).toEqual(["pull", "push", "new-branch", "switch"]);
    expect(host.querySelector(".v2-disabled-reason")).toBeNull();
    expect(host.textContent).not.toContain("Nothing to push");

    const push = host.querySelector<HTMLButtonElement>('[data-git-action="push"]')!;
    expect(push.disabled).toBe(true);
    expect(push.title).toBe("Nothing to push");
    const reason = document.getElementById(push.getAttribute("aria-describedby") ?? "");
    expect(reason?.textContent).toBe("Nothing to push");
  });

  it("keeps 2 columns when Pull is disabled without an upstream, promotes Push to primary, and exposes Pull's reason", () => {
    render({ upstream: null, ahead: 0, behind: 0 });
    const grid = host.querySelector("[data-git-actions]")!;
    expect([...grid.children].map(el => el.tagName)).toEqual(["BUTTON", "BUTTON", "BUTTON", "BUTTON"]);
    const pull = host.querySelector<HTMLButtonElement>('[data-git-action="pull"]')!;
    const push = host.querySelector<HTMLButtonElement>('[data-git-action="push"]')!;
    expect(pull.disabled).toBe(true);
    expect(document.getElementById(pull.getAttribute("aria-describedby") ?? "")?.textContent).toBe("This branch has no upstream to pull from");
    expect(push.disabled).toBe(false);
    expect(push.getAttribute("data-variant")).toBe("primary");
  });

  it("gives every action an icon, shows ahead/behind as count chips rather than raw arrows, and highlights the pending sync variant", () => {
    render({ ahead: 1, behind: 2 });
    for (const action of ["pull", "push", "new-branch", "switch"]) {
      const btn = host.querySelector(`[data-git-action="${action}"]`)!;
      expect(btn.querySelector("svg")).not.toBeNull();
      expect(btn.className).toContain("whitespace-nowrap");
    }
    const pull = host.querySelector('[data-git-action="pull"]')!;
    const push = host.querySelector('[data-git-action="push"]')!;
    const newBranch = host.querySelector('[data-git-action="new-branch"]')!;
    const switchBranch = host.querySelector('[data-git-action="switch"]')!;
    expect(pull.getAttribute("data-variant")).toBe("primary");
    expect(pull.querySelector('[data-count="2"]')?.textContent).toBe("2");
    expect(pull.textContent).not.toContain("↓");
    expect(push.getAttribute("data-variant")).toBe("secondary");
    expect(push.querySelector('[data-count="1"]')?.textContent).toBe("1");
    expect(push.textContent).not.toContain("↑");
    expect(newBranch.getAttribute("data-variant")).toBe("quiet");
    expect(switchBranch.getAttribute("data-variant")).toBe("quiet");

    render({ ahead: 3, behind: 0 });
    expect(host.querySelector('[data-git-action="pull"]')?.getAttribute("data-variant")).toBe("secondary");
    expect(host.querySelector('[data-git-action="pull"] [data-count]')).toBeNull();
    expect(host.querySelector('[data-git-action="push"]')?.getAttribute("data-variant")).toBe("primary");
    expect(host.querySelector('[data-git-action="push"] [data-count="3"]')?.textContent).toBe("3");
  });
});
