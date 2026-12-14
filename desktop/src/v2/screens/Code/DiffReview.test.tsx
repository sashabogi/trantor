// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockIPC, clearMocks } from "@tauri-apps/api/mocks";
import { HubClient } from "../../../shared/api/client";
import { DiffReview, type ReviewFiles } from "./DiffReview";
import { DiffView, type DiffLayout } from "./DiffView";
import { parseUnifiedDiff } from "./diff";
import { composeReviewPrompt, loadReview } from "./reviewComments";
let watch: ((paths: string[]) => void) | null = null;
const mocks = { read: vi.fn<ReviewFiles["read"]>(), send: vi.fn<HubClient["send"]>(), apply: vi.fn() };
const reviewFiles: ReviewFiles = {
  read: mocks.read,
  readAtHead: async () => "first\nold\nlast",
  watch: (_project, _scope, changed) => { watch = changed; return () => { watch = null; }; },
};
// SAFETY: React reads this optional test-environment flag on the global object.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const files = parseUnifiedDiff("diff --git a/a.ts b/a.ts\n@@ -1,3 +1,4 @@\n first\n-old\n+new\n+extra\n last");
let root: Root, host: HTMLDivElement, client: HubClient;
beforeEach(() => {
  localStorage.clear();
  mockIPC(command => { if (command === "machine_id") return "test-host"; throw new Error(`Unexpected command: ${command}`); });
  mocks.read.mockReset().mockResolvedValue({ text: "first\nnew\nextra\nlast", truncated: false, bytes: 0 });
  mocks.send.mockReset().mockResolvedValue({ ok: true, id: 1 });
  mocks.apply.mockReset().mockResolvedValue(undefined);
  client = new HubClient("http://hub.test");
  vi.spyOn(client, "peers").mockResolvedValue([{ session: "test-host:project-a", project: "project-a" }, { session: "codex-2:project-a", project: "project-a" }, { session: "codex-3:other-project", project: "other-project" }]);
  vi.spyOn(client, "send").mockImplementation(mocks.send);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); clearMocks(); });
const mount = (layout: DiffLayout = "combined", scope: string | null = null, project = "project-a", shown = files) => act(async () => {
  root.render(<DiffReview project={project} client={client} scope={scope} visible files={reviewFiles}><DiffView files={shown} layout={layout} onLayout={() => {}} onAddToChat={() => {}} onApply={mocks.apply} /></DiffReview>);
});
const click = (el: Element | null | undefined, shiftKey = false) => act(async () => { if (!el) throw new Error("Missing element"); el.dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey })); });
const button = (text: string) => [...host.querySelectorAll("button")].find(b => b.textContent === text);
const gutter = (line: number, side = "new") => host.querySelector(`button[aria-label="Comment on a.ts:${line} (${side})"]`);
const type = (text: string) => act(async () => {
  const input = host.querySelector("textarea")!;
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, text);
  input.dispatchEvent(new Event("input", { bubbles: true }));
});
const key = (el: Element | null, key: string, metaKey = false) => act(async () => { el?.dispatchEvent(new KeyboardEvent("keydown", { key, metaKey, bubbles: true })); });
const add = async (line: number, text: string) => { await click(gutter(line)); await type(text); await key(host.querySelector("textarea"), "Enter", true); };
describe("diff review loop", () => {
  it.each(["combined", "split"] as const)("adds a range, resolves and sends one prompt in %s", async layout => {
    await mount(layout);
    await click(gutter(2)); await click(gutter(3), true); await type("Check both lines."); await click(button("Save comment"));
    await add(4, "Already addressed.");
    const articles = host.querySelectorAll("article");
    await click([...articles[1].querySelectorAll("button")].find(b => b.textContent === "Resolve"));
    expect(host.querySelectorAll("article")).toHaveLength(1);
    const expected = composeReviewPrompt(loadReview("project-a"));
    await click(button("Send to agent"));
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(mocks.send).toHaveBeenCalledWith("test-host:project-a", expected, "project-a");
    expect(expected).toContain("a.ts:2-3 (new lines)\n```\nnew\nextra\n```\nCheck both lines.");
    expect(expected).not.toContain("Already addressed.");
    expect(host.textContent).toContain("Review sent. Comments stay open until resolved.");
    expect(host.querySelectorAll("article")).toHaveLength(1);
    expect(mocks.apply).not.toHaveBeenCalled();
    expect(host.querySelector('[data-selected="true"]')).toBeNull();
    expect(host.querySelector('option[value="codex-3:other-project"]')).toBeNull();
  });
  it("opens with c on a focused context line and Escape cancels without saving", async () => {
    await mount();
    await key(host.querySelector('[aria-label="a.ts:1 new line"]'), "c");
    expect(host.querySelector("textarea")).not.toBeNull();
    await type("discard this"); await key(host.querySelector("textarea"), "Escape");
    expect(host.querySelector("textarea")).toBeNull();
    expect(loadReview("project-a")).toEqual([]);
  });
  it("supports gutter drag ranges", async () => {
    await mount();
    await act(async () => { gutter(2)!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, buttons: 1 })); });
    await act(async () => { gutter(3)!.closest(".group")!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, buttons: 1 })); });
    await type("Dragged range"); await click(button("Save comment"));
    expect(loadReview("project-a")[0].anchor.excerpt).toBe("new\nextra");
  });
  it("reanchors after a revision and retains missing code as outdated", async () => {
    await mount(); await add(2, "Follow this code.");
    mocks.read.mockResolvedValue({ text: "inserted\nfirst\nnew\nextra\nlast", truncated: false, bytes: 0 });
    await act(async () => { watch?.(["a.ts"]); });
    expect(loadReview("project-a")[0].anchor.start).toBe(3);
    const revised = parseUnifiedDiff("diff --git a/a.ts b/a.ts\n@@ -1,3 +1,5 @@\n+inserted\n first\n-old\n+new\n+extra\n last");
    await mount("combined", null, "project-a", revised);
    expect(gutter(3)?.closest(".group")?.textContent).toContain("Follow this code.");
    mocks.read.mockResolvedValue({ text: "first\nreplacement\nlast", truncated: false, bytes: 0 });
    await act(async () => { watch?.(["a.ts"]); });
    expect(host.querySelector("article")?.textContent).toContain("outdated");
    expect(loadReview("project-a")[0].anchor.excerpt).toBe("new");
    await click(button("Send to agent"));
    expect(mocks.send.mock.calls[0][1]).toContain("outdated");
  });
  it("persists across remounts, isolates projects, deletes, and sends to the chosen seat", async () => {
    await mount(); await add(2, "Persistent comment");
    await act(async () => { root.unmount(); root = createRoot(host); });
    await mount(); expect(host.querySelectorAll("article")).toHaveLength(1);
    await act(async () => {
      const select = host.querySelector("select")!; select.value = "codex-2:project-a"; select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await click(button("Send to agent")); expect(mocks.send.mock.calls[0][0]).toBe("codex-2:project-a");
    await mount("combined", null, "project-b"); expect(host.querySelectorAll("article")).toHaveLength(0);
    await mount(); await click(button("Delete")); expect(loadReview("project-a")).toEqual([]);
  });
  it("does not invalidate on partial or failed reads, but marks a deleted file outdated", async () => {
    await mount(); await add(2, "Keep this note");
    mocks.read.mockResolvedValue({ text: "partial", truncated: true, bytes: 0 });
    await act(async () => { watch?.(["a.ts"]); });
    expect(loadReview("project-a")[0].outdated).toBe(false);
    mocks.read.mockRejectedValue(new Error("permission denied"));
    await act(async () => { watch?.(["a.ts"]); });
    expect(loadReview("project-a")[0].outdated).toBe(false);
    mocks.read.mockRejectedValue("cannot read a.ts: No such file or directory (os error 2)");
    await act(async () => { watch?.(["a.ts"]); });
    expect(loadReview("project-a")[0].outdated).toBe(true);
  });
  it("never resends resolved comments after reopening the project", async () => {
    await mount(); await add(2, "Finished review"); await click(button("Resolve"));
    await act(async () => { root.unmount(); root = createRoot(host); });
    await mount();
    expect(host.querySelectorAll("article")).toHaveLength(0);
    expect(button("Send to agent")?.disabled).toBe(true);
    await add(3, "New review"); await click(button("Send to agent"));
    expect(mocks.send.mock.calls[0][1]).not.toContain("Finished review");
    expect(mocks.send.mock.calls[0][1]).toContain("New review");
  });
  it("keeps comments open on delivery failure and allows retry", async () => {
    await mount(); await add(2, "Retry me"); mocks.send.mockRejectedValueOnce(new Error("offline"));
    await click(button("Send to agent")); expect(host.textContent).toContain("Review not sent: offline");
    expect(host.querySelectorAll("article")).toHaveLength(1);
    await click(button("Send to agent")); expect(mocks.send).toHaveBeenCalledTimes(2);
  });
});
