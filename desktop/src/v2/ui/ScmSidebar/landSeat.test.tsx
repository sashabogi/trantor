// @vitest-environment happy-dom
// #14730 Step 4: Developer mode's Land merges a seat's branch into the operator's checkout only after
// re-reading the checkout and asking the hub's git policy; a refusal names the mode and the reason.
// Fakes: the Tauri IPC and an injected hub client.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import type { GitPolicy, SeatReview } from "../../../shared/api/client";
import type { SeatInfo } from "../../screens/Code/model";
import { BranchesSection } from "./BranchesSection";
import { seenOf } from "./GitBar";
import { landSeat, landVerdict, type LandClient } from "./landSeat";

// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const TIP = "f".repeat(40);
const MAIN = { branch: "main", upstream: "origin/main", ahead: 0, behind: 0, status: [], counts: [], log: [{ sha: "head1", author: "op", when: "now", subject: "s" }] };
const policyOf = (mode: GitPolicy["mode"], land: GitPolicy["effective"]["land"]): GitPolicy =>
  ({ mode, revision: 1, effective: { land, integrate: land, push: "click" } });
const reviewOf = (approvedTip: string | null, pendingCount: number): SeatReview =>
  ({ project: "p", seat: "glm-5", tip: TIP, base: "b", hunks: [], pendingCount, approvedTip, reapprove: false });
const SEATS: SeatInfo[] = [
  { seat: "glm-5", presence: "working", branch: "seat/glm-5", ahead: 2, machine: null, hasWorktree: true },
  { seat: "kimi-9", presence: "offline", branch: "seat/kimi-9", ahead: 0, machine: null, hasWorktree: true },
];

type Args = { name?: string; agent?: string };
let calls: { command: string; args: Args }[];
let panel: typeof MAIN;
let mergeReply: string;
let policy: GitPolicy | Error;
let review: SeatReview | null;
let host: HTMLDivElement;
let root: Root;
const client: LandClient = {
  gitPolicy: async () => { if (policy instanceof Error) throw policy; return policy; },
  review: async () => review,
};

beforeEach(() => {
  calls = []; panel = MAIN; policy = policyOf("developer", "click"); review = null;
  mergeReply = JSON.stringify({ status: "done", reason: "merge seat/glm-5 completed", conflicts: [] });
  const mem = new Map<string, string>([["trantor.v2.mode", "developer"]]);
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, v); },
    removeItem: (k: string) => { mem.delete(k); }, clear: () => mem.clear(), key: () => null, length: 0,
  });
  mockIPC((command, payload) => {
    // SAFETY: mockIPC types payload as unknown; these commands are invoked with an object of named args.
    calls.push({ command, args: (payload ?? {}) as Args });
    if (command === "git_panel") return JSON.stringify(panel);
    if (command === "git_branch_list") return JSON.stringify({ default_branch: "main", current: "main", branches: [
      { name: "main", sha: "1", committed_at: 0, ahead: 0, behind: 0, current: true, remote: false, worktree: null },
      { name: "seat/glm-5", sha: TIP, committed_at: 0, ahead: 2, behind: 0, current: false, remote: false, worktree: "/w" },
    ] });
    if (command === "git_branch_merge") return mergeReply;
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

const land = (branch = "seat/glm-5") => landSeat({ project: "p", seat: "glm-5", branch, seen: seenOf(MAIN), client });
const merged = () => calls.filter(c => c.command === "git_branch_merge");

describe("landVerdict", () => {
  it("lets a click or auto rule through, and holds a review rule to the approved tip", () => {
    expect(landVerdict(policyOf("developer", "click"), null, TIP)).toBeNull();
    expect(landVerdict(policyOf("orchestrator", "auto"), null, TIP)).toBeNull();
    expect(landVerdict(policyOf("mixed", "review"), reviewOf(TIP, 0), TIP)).toBeNull();
    expect(landVerdict(policyOf("mixed", "review"), reviewOf(null, 3), TIP)).toMatch(/^Mixed mode: land requires every hunk approved at the current tip \(3 of 0 hunks pending\)/);
    expect(landVerdict(policyOf("mixed", "review"), reviewOf("old", 0), TIP)).toMatch(/older tip/);
    expect(landVerdict(policyOf("mixed", "review"), null, TIP)).toMatch(/no review was published/);
  });
});

describe("landSeat", () => {
  it("re-reads the checkout, asks the policy, then merges the seat branch into the operator's checkout", async () => {
    const out = await land();
    expect(out).toEqual({ landed: true, result: { status: "done", reason: "merge seat/glm-5 completed", conflicts: [] } });
    expect(calls.map(c => c.command)).toEqual(["git_panel", "git_branch_list", "git_branch_merge"]);
    expect(merged()[0].args).toMatchObject({ name: "seat/glm-5" });
    expect(merged()[0].args.agent).toBeUndefined();
  });

  it("refuses when the checkout moved since the operator looked", async () => {
    panel = { ...MAIN, log: [{ ...MAIN.log[0], sha: "head2" }] };
    const out = await land();
    expect(out).toMatchObject({ landed: false });
    expect(out.landed ? "" : out.reason).toMatch(/HEAD moved/);
    expect(merged()).toHaveLength(0);
  });

  it("refuses with the mode and reason when the policy needs review the seat does not have", async () => {
    policy = policyOf("mixed", "review");
    review = reviewOf(null, 2);
    const out = await land();
    expect(out.landed ? "" : out.reason).toMatch(/^Mixed mode: land requires every hunk approved/);
    expect(merged()).toHaveLength(0);
  });

  it("lands under review once every hunk is approved at the seat's current tip", async () => {
    policy = policyOf("mixed", "review");
    review = reviewOf(TIP, 0);
    expect((await land()).landed).toBe(true);
    expect(merged()).toHaveLength(1);
  });

  it("refuses when the policy cannot be read or the branch is missing, and never merges", async () => {
    policy = new Error("GET /projects/p/git-policy → 503");
    expect(await land()).toMatchObject({ landed: false, reason: expect.stringMatching(/Could not read the project's git policy/) });
    policy = policyOf("developer", "click");
    expect(await land("seat/nobody")).toMatchObject({ landed: false, reason: expect.stringMatching(/not a branch/) });
    expect(merged()).toHaveLength(0);
  });
});

describe("the Land button on a seat row", () => {
  const flush = () => act(async () => { await new Promise(r => setTimeout(r, 20)); });
  const render = async (withLand: boolean) => {
    let landed = 0;
    await act(async () => {
      root.render(<BranchesSection project="p" scope={null} seats={SEATS} onPickScope={() => {}}
        client={{ worktreeStatuses: async () => [], streamWorktreeStatuses: () => () => {} }}
        land={withLand ? { client, onLanded: () => { landed += 1; } } : undefined} />);
    });
    await flush(); await flush();
    return () => landed;
  };

  it("shows only with a land client, only on a seat with work ahead, and lands on click", async () => {
    await render(false);
    expect(host.querySelector("[data-land]")).toBeNull();
    const landed = await render(true);
    expect(host.querySelector('[data-land="glm-5"]')).not.toBeNull();
    expect(host.querySelector('[data-land="kimi-9"]')).toBeNull();
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-land="glm-5"]')?.click(); });
    await flush();
    expect(merged()).toHaveLength(1);
    expect(host.querySelector("[data-land-outcome]")?.textContent).toBe("Landed seat/glm-5");
    expect(landed()).toBe(1);
  });

  it("shows the refusal with the mode when the policy says no", async () => {
    policy = policyOf("mixed", "review");
    await render(true);
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-land="glm-5"]')?.click(); });
    await flush();
    expect(merged()).toHaveLength(0);
    const line = host.querySelector('[data-land-outcome][role="alert"]');
    expect(line?.textContent).toMatch(/^Mixed mode: land requires/);
  });
});
