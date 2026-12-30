// @vitest-environment happy-dom
import { selectionChatAction } from "../../features/code/selectionChat";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { TerminalPane } from "../../features/workspace/TerminalPane";
import { makeTerminalDouble, installResizeObserver } from "../../features/workspace/terminalDouble";
import { DiffView } from "../screens/Code/DiffView";
import { parseUnifiedDiff } from "../screens/Code/diff";
import { addSelectionToChat, watchSelectionDraft } from "../screens/Workspace/selectionDraft";
import { ChatContextRows } from "../screens/Settings/GeneralPages";
import { setChatContextEnabled } from "./chatContextSettings";
import { ScreenshotPins, screenshotPinsApi, type ScreenshotPinsApi } from "./ScreenshotPins";
import { pageCovered } from "../screens/Workspace/browserCover";
import { drawScreenshotPins, pinAt, pinLegend } from "./screenshotPinsModel";
import { makeChip, serializeForSend } from "../../features/chat/attachments";
import { AttachmentRow } from "./AttachmentRow";
import { Composer2 } from "./Composer2";
import { fromStored, toStored } from "../../features/chat/composerDraft";
import { useAttachments } from "./useAttachments";

// SAFETY: React's test flag is deliberately added to the global test fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
installResizeObserver();
let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value), removeItem: (key: string) => storage.delete(key) });
  mockIPC(() => null);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); clearMocks(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
async function click(text: string) {
  const button = [...document.querySelectorAll("button")].find(b => b.textContent?.includes(text));
  expect(button, text).toBeTruthy();
  await act(async () => button?.click());
}

it("terminal selection offers Add to chat with its pane, without writing terminal input", async () => {
  const d = makeTerminalDouble();
  const create = d.deps.createSession;
  let selected = "";
  let changed = () => {};
  const dispose = vi.fn();
  d.deps.createSession = (host, context) => ({ ...create(host, context), getSelection: () => selected, onSelectionChange: callback => { changed = callback; return { dispose }; } });
  const received: string[] = [];
  const off = watchSelectionDraft("trantor", text => received.push(text));
  await act(async () => root.render(<TerminalPane project="trantor" agent="codex" deps={d.deps} />));
  expect(host.textContent).not.toContain("Add to chat");
  await act(async () => { selected = "error: failed\nretry"; changed(); });
  await click("Add to chat");
  expect(received).toEqual(["Terminal codex · pane pane-1\n```\nerror: failed\nretry\n```"]);
  expect(d.written).toEqual([]);
  await act(async () => setChatContextEnabled("selection", false));
  expect(host.textContent).not.toContain("Add to chat");
  off();
});

it("diff selection adds only selected text with file and hunk, preserving whole-hunk action when disabled", async () => {
  const files = parseUnifiedDiff("diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new\n");
  const added = vi.fn();
  await act(async () => root.render(<DiffView files={files} layout="combined" onLayout={() => {}} onAddToChat={added} />));
  const text = host.querySelector('[data-kind="add"] .pr-4');
  expect(text).toBeTruthy();
  const range = document.createRange(); range.selectNodeContents(text!);
  const selection = window.getSelection()!; selection.removeAllRanges(); selection.addRange(range);
  await act(async () => text?.dispatchEvent(new MouseEvent("mouseup", { bubbles: true })));
  await click("Add to chat");
  expect(added.mock.calls[0][0]).toBe("Diff a.ts @@ -1 +1 @@\n```\nnew\n```");
  await act(async () => setChatContextEnabled("selection", false));
  await click("Add to chat");
  expect(added.mock.calls[1][0]).toContain("-old");
});

it("selection draft handoff is scoped to the project and removed on cleanup", () => {
  const add = vi.fn(); const off = watchSelectionDraft("trantor", add);
  addSelectionToChat("other", "wrong project"); expect(add).not.toHaveBeenCalled();
  addSelectionToChat("trantor", "src/a.ts:2\nselected"); expect(add).toHaveBeenCalledWith("src/a.ts:2\nselected");
  off(); addSelectionToChat("trantor", "stale"); expect(add).toHaveBeenCalledTimes(1);
});

it("settings independently disable selection and pins and persist the controls", async () => {
  await act(async () => root.render(<ChatContextRows />));
  const controls = host.querySelectorAll('[role="switch"]');
  expect(controls.length).toBe(2);
  await act(async () => controls[0].dispatchEvent(new MouseEvent("click", { bubbles: true })));
  expect(controls[0].getAttribute("aria-checked")).toBe("false");
  expect(controls[1].getAttribute("aria-checked")).toBe("true");
  expect(localStorage.getItem("trantor.chat-context.selection")).toBe("off");
});

it("image chips offer annotation while ordinary files do not", async () => {
  const annotate = vi.fn(); const image = makeChip("image", "/shot.png", 100);
  await act(async () => root.render(<AttachmentRow chips={[image, makeChip("file", "/a.txt", 10)]} onRemove={() => {}} onAnnotate={annotate} />));
  await click("Add pins"); expect(annotate).toHaveBeenCalledWith(image);
  expect([...document.querySelectorAll("button")].filter(b => b.textContent?.includes("Add pins"))).toHaveLength(1);
});

it("two screenshot clicks save numbered pins and their legend without sending", async () => {
  const save = vi.fn(async () => "/annotated.png");
  const api: ScreenshotPinsApi = { load: async () => "data:image/png;base64,AAAA", save };
  const applied = vi.fn(); const close = vi.fn();
  await act(async () => root.render(<ScreenshotPins chip={makeChip("shot", "/shot.png", null)} api={api} onApply={applied} onClose={close} />));
  const image = document.querySelector("img")!;
  vi.spyOn(image, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 200, 100));
  await act(async () => image.dispatchEvent(new Event("load")));
  await act(async () => image.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: 40, clientY: 30 })));
  await act(async () => image.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: 100, clientY: 80 })));
  expect(document.querySelectorAll("input")).toHaveLength(2);
  await click("Apply pins");
  expect(save.mock.calls[0]).toEqual([image, [{ x: .2, y: .3, label: "" }, { x: .5, y: .8, label: "" }]]);
  expect(applied).toHaveBeenCalledWith("/annotated.png", "Screenshot shot.png:\nPin 1: at 20%, 30%\nPin 2: at 50%, 80%", { path: "/shot.png", name: "shot.png", pins: [{ x: .2, y: .3, label: "" }, { x: .5, y: .8, label: "" }] });
  expect(close).toHaveBeenCalledOnce();
});

it("failed screenshot saving keeps the original attachment and permits retry", async () => {
  const api: ScreenshotPinsApi = { load: async () => "data:image/png;base64,AAAA", save: async () => { throw new Error("disk full"); } };
  const applied = vi.fn();
  await act(async () => root.render(<ScreenshotPins chip={makeChip("shot", "/shot.png", null)} api={api} onApply={applied} onClose={() => {}} />));
  const image = document.querySelector("img")!;
  vi.spyOn(image, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 100, 100));
  await act(async () => { image.dispatchEvent(new Event("load")); });
  await act(async () => image.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: 50, clientY: 50 })));
  await click("Apply pins");
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("disk full");
  expect(applied).not.toHaveBeenCalled();
});

it("rasterizes sequential numbers at original image resolution and serializes the legend with the image", () => {
  const image = document.createElement("img");
  Object.defineProperties(image, { naturalWidth: { value: 1000 }, naturalHeight: { value: 500 } });
  const drawImage = vi.fn(), fillText = vi.fn();
  const context: Parameters<typeof drawScreenshotPins>[0] = { font: "", textAlign: "center", textBaseline: "middle", fillStyle: "", strokeStyle: "", lineWidth: 2, drawImage, fillText, beginPath: vi.fn(), arc: vi.fn(), fill: vi.fn(), stroke: vi.fn() };
  drawScreenshotPins(context, image, [pinAt(25, 25, 100, 100), pinAt(75, 75, 100, 100)]);
  expect(drawImage).toHaveBeenCalledWith(image, 0, 0, 1000, 500);
  expect(fillText.mock.calls).toEqual([["1", 250, 125], ["2", 750, 375]]);
  const legend = pinLegend("shot.png", [{ x: .25, y: .25, label: "wrong button" }]);
  expect(serializeForSend([makeChip("image", "/annotated.png", null)], legend)).toBe("/annotated.png Screenshot shot.png:\nPin 1: wrong button");
});

it("file action adds selected lines and source without sending, and respects its setting", () => {
  const add = vi.fn(); const off = watchSelectionDraft("trantor", add);
  let enabled = true;
  const action = selectionChatAction("trantor", "src/file.ts", "codex", () => enabled);
  const editor = {
    getSelection: () => ({ startLineNumber: 3, startColumn: 1, endLineNumber: 5, endColumn: 1 }),
    getModel: () => ({ getValueInRange: () => "first\nsecond\n" }),
  };
  action.run(editor);
  expect(add).toHaveBeenCalledWith("src/file.ts:3-4 (seat codex)\n```\nfirst\nsecond\n```");
  enabled = false; action.run(editor); expect(add).toHaveBeenCalledTimes(1);
  off();
});

it.each(["paste", "drop"])("%s screenshot is replaced by the annotated image and legend only sends on explicit Send", async door => {
  mockIPC(command => {
    if (command === "save_pasted_image") return "/original.png";
    if (command === "attachment_info") return { bytes: 100, thumb: "data:image/png;base64,AAAA" };
    return null;
  });
  vi.spyOn(screenshotPinsApi, "save").mockResolvedValue("/annotated.png");
  const sent = vi.fn();
  function Harness() {
    const [value, setValue] = useState("Please check this");
    const attachments = useAttachments();
    return <Composer2 value={value} onChange={setValue} label="Message" agent="orchestrator" model={{ id: "opus", label: "Opus" }} contextPct={null}
      attachments={attachments} onSend={text => sent(attachments.serialize(text))} />;
  }
  await act(async () => root.render(<Harness />));
  const file = new File([new Uint8Array([137, 80, 78, 71])], "shot.png", { type: "image/png" });
  const event = new Event(door, { bubbles: true, cancelable: true });
  if (door === "paste") Object.defineProperty(event, "clipboardData", { value: { items: [{ kind: "file", type: "image/png", getAsFile: () => file }] } });
  else Object.defineProperty(event, "dataTransfer", { value: { files: [file] } });
  await act(async () => { host.querySelector("textarea")?.dispatchEvent(event); });
  await click("Add pins");
  const image = document.querySelector('[role="dialog"] img')!;
  vi.spyOn(image, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 100, 100));
  await act(async () => image.dispatchEvent(new Event("load")));
  await act(async () => image.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: 20, clientY: 30 })));
  await act(async () => image.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: 70, clientY: 80 })));
  expect(sent).not.toHaveBeenCalled();
  await click("Apply pins");
  expect(host.querySelector("textarea")?.value).toContain("Pin 2: at 70%, 80%");
  expect(sent).not.toHaveBeenCalled();
  await click("Add pins");
  expect(document.querySelectorAll('[role="dialog"] input')).toHaveLength(2);
  expect(document.querySelector('[role="alert"]')).toBeNull();
  await click("Cancel");
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Send"]')?.click());
  expect(sent).toHaveBeenCalledWith("/annotated.png Please check this\n\nScreenshot original.png:\nPin 1: at 20%, 30%\nPin 2: at 70%, 80%");
});

it("reopens a pinned attachment with its original image and editable pins above the browser", async () => {
  const load = vi.fn(async () => "data:image/png;base64,AAAA");
  const chip = { ...makeChip("shot", "/annotated.png", null), annotation: { path: "/original.png", name: "original.png", pins: [{ x: .2, y: .3, label: "wrong button" }] } };
  await act(async () => root.render(<div style={{ transform: "translateX(-300px)", overflow: "hidden", width: 350 }}><ScreenshotPins chip={fromStored("trantor", JSON.parse(JSON.stringify(toStored({ project: "trantor", text: "", chips: [chip] }))))!.chips[0]} api={{ load, save: vi.fn() }} onApply={vi.fn()} onClose={vi.fn()} /></div>));
  expect(load).toHaveBeenCalledWith("/original.png");
  const dialog = document.querySelector('[role="dialog"]')!;
  expect(host.contains(dialog)).toBe(false);
  expect(dialog.querySelector<HTMLInputElement>('input[aria-label="Pin 1 description"]')?.value).toBe("wrong button");
  expect(pageCovered(host)).toBe(true);
});
