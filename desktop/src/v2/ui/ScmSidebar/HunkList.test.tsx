// @vitest-environment happy-dom
// #14730 Step 3: per-hunk stage and unstage inline in the sidebar. Each action re-reads the file's diff
// and refuses when the hunk it showed moved. Fakes: the Tauri IPC.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { HUNK_MOVED, HunkList, sameHunk } from "./HunkList";
import { parseUnifiedDiff } from "../../screens/Code/diff";

// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const TWO_HUNKS = [
  "diff --git a/a.ts b/a.ts", "--- a/a.ts", "+++ b/a.ts",
  "@@ -1,2 +1,2 @@", " keep", "-old one", "+new one",
  "@@ -10,2 +10,3 @@", " ten", "+added", " eleven", "",
].join("\n");
const MOVED = TWO_HUNKS.replace("+new one", "+someone else wrote this");

type Args = { path?: string; side?: string; patch?: string; action?: string };
let calls: { command: string; args: Args }[];
let diffs: string[];
let mutated: number;
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  calls = []; diffs = []; mutated = 0;
  mockIPC((command, payload) => {
    // SAFETY: mockIPC types payload as unknown; these commands are invoked with an object of named args.
    calls.push({ command, args: (payload ?? {}) as Args });
    if (command === "file_diff") return diffs.length > 1 ? diffs.shift() : diffs[0] ?? "";
    if (command === "git_apply_patch") return "applied";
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
});

const flush = () => act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); await new Promise(r => setTimeout(r, 0)); });
const render = async (side: "staged" | "unstaged") => {
  act(() => root.render(<HunkList project="p" scope={null} path="a.ts" side={side} revision="r1" onMutated={() => { mutated++; }} />));
  await flush();
};
const buttons = () => [...host.querySelectorAll<HTMLButtonElement>("[data-hunk] button")];

describe("sameHunk", () => {
  const shown = parseUnifiedDiff(TWO_HUNKS)[0];
  it("finds the identical hunk in a fresh read and refuses a changed one", () => {
    expect(sameHunk(parseUnifiedDiff(TWO_HUNKS)[0], shown, shown.hunks[0])?.header).toBe("@@ -1,2 +1,2 @@");
    expect(sameHunk(parseUnifiedDiff(MOVED)[0], shown, shown.hunks[0])).toBeNull();
    expect(sameHunk(parseUnifiedDiff(MOVED)[0], shown, shown.hunks[1])?.header).toBe("@@ -10,2 +10,3 @@");
    expect(sameHunk(null, shown, shown.hunks[0])).toBeNull();
  });
});

describe("the inline hunk list", () => {
  it("lists each hunk and stages only the one clicked, after re-reading the unstaged side", async () => {
    diffs = [TWO_HUNKS];
    await render("unstaged");
    expect(buttons().map(b => b.textContent)).toEqual(["Stage", "Stage"]);
    await act(async () => { buttons()[1].click(); });
    await flush();
    const reads = calls.filter(c => c.command === "file_diff");
    expect(reads.length).toBeGreaterThanOrEqual(2);
    expect(reads.every(r => r.args.side === "unstaged")).toBe(true);
    const applied = calls.filter(c => c.command === "git_apply_patch");
    expect(applied).toHaveLength(1);
    expect(applied[0].args.action).toBe("stage");
    expect(applied[0].args.patch).toContain("+added");
    expect(applied[0].args.patch).not.toContain("+new one");
    expect(mutated).toBe(1);
  });

  it("unstages from the staged side", async () => {
    diffs = [TWO_HUNKS];
    await render("staged");
    expect(buttons()[0].textContent).toBe("Unstage");
    await act(async () => { buttons()[0].click(); });
    await flush();
    const applied = calls.find(c => c.command === "git_apply_patch");
    expect(applied?.args.action).toBe("unstage");
    expect(applied?.args.patch).toContain("+new one");
  });

  it("refuses and reloads when the hunk moved between showing and clicking", async () => {
    diffs = [TWO_HUNKS, MOVED];
    await render("unstaged");
    await act(async () => { buttons()[0].click(); });
    await flush();
    expect(calls.some(c => c.command === "git_apply_patch")).toBe(false);
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(HUNK_MOVED);
    expect(mutated).toBe(0);
    expect(host.querySelector('[data-hunk="@@ -1,2 +1,2 @@"]')).not.toBeNull();
  });

  it("says so when the side has no hunks", async () => {
    diffs = [""];
    await render("unstaged");
    expect(host.textContent).toContain("No hunks on this side.");
  });
});
