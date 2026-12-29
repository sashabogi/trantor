// @vitest-environment happy-dom
// #13984 drill: the 2.0 composer takes files three ways (drop, paste, paperclip) and sends them the classic way.
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks, mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { emit } from "@tauri-apps/api/event";
import { normalizeAttachments } from "../../features/chat/streaming";
import { Composer2 } from "./Composer2";
import { useAttachments } from "./useAttachments";
// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
let sent: string[];
let calls: Array<{ cmd: string; args: unknown }>;
let saved: number;
let pasteboard: string[];
const realFromPoint = document.elementFromPoint.bind(document);

// The adapter's own send formula (ComposerAdapter.send), so the encoding under test is the shipped one.
function Harness() {
  const [value, setValue] = useState("");
  const attachments = useAttachments();
  return (
    <div data-chat-drop-target>
      <div data-testid="transcript">Chat transcript</div>
      <Composer2 value={value} onChange={setValue} label="Message the orchestrator" agent="orchestrator"
        model={{ id: "claude-opus-5-5", label: "opus 5.5" }} contextPct={null}
        attachments={attachments}
        onSend={raw => { sent.push(normalizeAttachments(attachments.serialize(raw).trim())); setValue(""); attachments.clear(); }} />
    </div>
  );
}

beforeEach(() => {
  sent = []; calls = []; saved = 0; pasteboard = [];
  mockIPC((cmd, args) => {
    calls.push({ cmd, args });
    if (cmd === "save_pasted_image") return `/Users/me/.agent-bus/attachments/pasted-${++saved}.png`;
    if (cmd === "drag_pasteboard_images") return pasteboard;
    if (cmd === "attachment_info") return { bytes: 2048, thumb: "data:image/png;base64,AAAA" };
    if (cmd === "plugin:window|scale_factor") return 2;
    return null;
  }, { shouldMockEvents: true });
  mockWindows("main");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); clearMocks(); document.elementFromPoint = realFromPoint; });

const flush = () => act(async () => { await new Promise(r => setTimeout(r, 10)); });
const chips = () => host.querySelectorAll("[data-chip]");

async function mount() {
  act(() => root.render(<Harness />));
  await flush();
}

async function dropOnComposer(paths: string[]) {
  const box = host.querySelector("textarea");
  document.elementFromPoint = () => box;
  await act(async () => { await emit("tauri://drag-drop", { paths, position: { x: 10, y: 10 } }); });
  await flush();
}

function imageFile(name: string) {
  return new File([new Uint8Array([137, 80, 78, 71])], name, { type: "image/png" });
}

describe("Composer2 attachments", () => {
  it("traces native enter, first over, leave and drop without flooding updates (#15451)", async () => {
    await mount();
    document.elementFromPoint = () => host.querySelector("textarea");
    await act(async () => {
      await emit("tauri://drag-enter", { paths: [], position: { x: 10, y: 20 } });
      for (let x = 0; x < 30; x += 1) await emit("tauri://drag-over", { position: { x, y: 30 } });
      await emit("tauri://drag-leave", {});
      await emit("tauri://drag-enter", { paths: [], position: { x: 10, y: 20 } });
      await emit("tauri://drag-over", { position: { x: 11, y: 21 } });
      await emit("tauri://drag-drop", { paths: ["/tmp/shot.png"], position: { x: 12, y: 22 } });
    });
    await flush();
    const lines = calls.filter(c => c.cmd === "app_log").map(c => JSON.stringify(c.args)).filter(line => line.includes("drag #15451 frontend composer2"));
    expect(lines).toHaveLength(6);
    expect(lines.filter(line => line.includes("phase=over"))).toHaveLength(2);
    expect(lines.some(line => line.includes("phase=leave point=29,30 point_source=last"))).toBe(true);
    expect(lines.every(line => line.includes("scale=2"))).toBe(true);
    expect(chips().length).toBe(1);
  });

  it("a drop on the composer adds a chip with a thumbnail and a labelled remove button", async () => {
    await mount();
    await dropOnComposer(["/Users/me/Desktop/shot one.png"]);
    expect(chips().length).toBe(1);
    expect(host.querySelector("[data-chip] img")?.getAttribute("src")).toBe("data:image/png;base64,AAAA");
    const remove = host.querySelector<HTMLButtonElement>('[data-chip] button[aria-label="Remove shot one.png"]');
    expect(remove?.title).toBe("Remove shot one.png");
    act(() => remove?.click());
    expect(chips().length).toBe(0);
  });

  it("a drop that lands outside the chat column is ignored", async () => {
    await mount();
    document.elementFromPoint = () => document.body;
    await act(async () => { await emit("tauri://drag-drop", { paths: ["/Users/me/a.png"], position: { x: 1, y: 1 } }); });
    await flush();
    expect(chips().length).toBe(0);
  });

  it("Tauri file drops anywhere on the chat column attach several images and highlight the target", async () => {
    await mount();
    const transcript = host.querySelector('[data-testid="transcript"]');
    document.elementFromPoint = () => transcript;
    await act(async () => { await emit("tauri://drag-over", { position: { x: 1, y: 1 } }); });
    expect(host.querySelector("[data-v2-composer]")?.getAttribute("data-drop-active")).toBe("true");
    await act(async () => { await emit("tauri://drag-drop", { type: "drop", paths: ["/Users/me/a.png", "/Users/me/b.tiff"], position: { x: 1, y: 1 } }); });
    await flush();
    expect(chips().length).toBe(2);
    expect(host.querySelector("[data-v2-composer]")?.hasAttribute("data-drop-active")).toBe(false);
  });

  it("a drop with empty paths reads the drag pasteboard and attaches what it saved (#15038)", async () => {
    pasteboard = ["/Users/me/.agent-bus/attachments/pasted-1.png"];
    await mount();
    await dropOnComposer([]);
    expect(calls.filter(c => c.cmd === "drag_pasteboard_images").length).toBe(1);
    expect(chips().length).toBe(1);
    expect(host.querySelector('[role="status"]')).toBeNull();
    const trace = calls.find(c => c.cmd === "app_log" && JSON.stringify(c.args).includes("pasteboard=1"));
    expect(trace).toBeDefined();
  });

  it("a drop with empty paths and nothing on the pasteboard shows the images-only refusal (#15038)", async () => {
    await mount();
    await dropOnComposer([]);
    expect(chips().length).toBe(0);
    expect(host.querySelector('[role="status"]')?.textContent).toBe("Only images can be attached");
  });

  it("a drop that carries paths never touches the pasteboard command (#15038)", async () => {
    await mount();
    await dropOnComposer(["/Users/me/a.png"]);
    expect(chips().length).toBe(1);
    expect(calls.some(c => c.cmd === "drag_pasteboard_images")).toBe(false);
  });

  it("a non-image file drop is refused with the attachment error", async () => {
    await mount();
    document.elementFromPoint = () => host.querySelector('[data-testid="transcript"]');
    await act(async () => { await emit("tauri://drag-drop", { type: "drop", paths: ["/Users/me/notes.txt"], position: { x: 1, y: 1 } }); });
    await flush();
    expect(chips().length).toBe(0);
    expect(host.querySelector('[role="status"]')?.textContent).toBe("Only images can be attached");
  });

  it("HTML5 drops accept raw image data and file URLs on the chat column", async () => {
    await mount();
    const target = host.querySelector("[data-chat-drop-target]");
    const over = new Event("dragover", { bubbles: true, cancelable: true });
    await act(async () => { target?.dispatchEvent(over); });
    expect(over.defaultPrevented).toBe(true);
    expect(host.querySelector("[data-v2-composer]")?.getAttribute("data-drop-active")).toBe("true");
    const rawDrop = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(rawDrop, "dataTransfer", { value: { files: [imageFile("capture.png")], getData: () => "" } });
    await act(async () => { target?.dispatchEvent(rawDrop); });
    await flush();
    expect(calls.some(c => c.cmd === "save_pasted_image")).toBe(true);
    expect(chips().length).toBe(1);
    const urlDrop = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(urlDrop, "dataTransfer", { value: { files: [], getData: (kind: string) => kind === "text/uri-list" ? "file:///Users/me/Desktop/shot%20one.png" : "" } });
    await act(async () => { target?.dispatchEvent(urlDrop); });
    await flush();
    expect(chips().length).toBe(2);
    expect(host.querySelectorAll("[data-chip]")[1]?.getAttribute("title")).toBe("/Users/me/Desktop/shot one.png");
  });

  it("pasting an image saves it through save_pasted_image and adds a chip", async () => {
    await mount();
    const ta = host.querySelector("textarea");
    const file = imageFile("clip.png");
    const ev = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(ev, "clipboardData", { value: { items: [{ kind: "file", type: "image/png", getAsFile: () => file }] } });
    await act(async () => { ta?.dispatchEvent(ev); });
    await flush();
    expect(ev.defaultPrevented).toBe(true);
    expect(calls.find(c => c.cmd === "save_pasted_image")?.args).toMatchObject({ kind: "image/png" });
    expect(chips().length).toBe(1);
  });

  it.each([
    ["words with a picture of them", "two words\nand a line", false],
    ["an image with its link", "https://example.com/a.png", true],
    ["an image file with its name", "Screenshot at 5.07.png", true],
  ])("a clipboard holding %s never loses the words (#18935)", async (_name, text, prevented) => {
    await mount();
    const file = imageFile("clip.png");
    const ev = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(ev, "clipboardData", { value: { getData: () => text, items: [{ kind: "file", type: "image/png", getAsFile: () => file }] } });
    await act(async () => { host.querySelector("textarea")?.dispatchEvent(ev); });
    await flush();
    expect(ev.defaultPrevented).toBe(prevented);
    expect(chips().length).toBe(1);
  });

  it("the paperclip picker turns chosen images into chips", async () => {
    await mount();
    const input = host.querySelector<HTMLInputElement>('input[type="file"]');
    expect(input).not.toBeNull();
    Object.defineProperty(input, "files", { value: [imageFile("a.png"), imageFile("b.png")], configurable: true });
    await act(async () => { input?.dispatchEvent(new Event("change", { bubbles: true })); });
    await flush();
    expect(chips().length).toBe(2);
  });

  it("sends chips ahead of the words exactly like classic, and clears them", async () => {
    await mount();
    await dropOnComposer(["/Users/me/Desktop/one.png"]);
    const ta = host.querySelector("textarea");
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    act(() => { setter?.call(ta, "what is wrong here"); ta?.dispatchEvent(new Event("input", { bubbles: true })); });
    act(() => host.querySelector<HTMLButtonElement>('button[aria-label="Send"]')?.click());
    expect(sent).toEqual(["/Users/me/Desktop/one.png what is wrong here"]);
    expect(chips().length).toBe(0);
    await dropOnComposer(["/Users/me/Desktop/a.png", "/Users/me/Desktop/b.png"]);
    act(() => { setter?.call(ta, "compare"); ta?.dispatchEvent(new Event("input", { bubbles: true })); });
    act(() => host.querySelector<HTMLButtonElement>('button[aria-label="Send"]')?.click());
    expect(sent[1]).toBe("/Users/me/Desktop/a.png\n/Users/me/Desktop/b.png\ncompare");
  });

  it("chips alone are enough to send", async () => {
    await mount();
    await dropOnComposer(["/Users/me/Desktop/solo.png"]);
    const send = host.querySelector<HTMLButtonElement>('button[aria-label="Send"]');
    expect(send?.disabled).toBe(false);
    act(() => send?.click());
    expect(sent).toEqual(["/Users/me/Desktop/solo.png"]);
  });
});

describe("Composer2 without attachments", () => {
  it("draws no paperclip and no file input where nothing can be attached", () => {
    act(() => root.render(
      <Composer2 value="" onChange={vi.fn()} onSend={vi.fn()} label="m" agent="orchestrator" model={{ id: "x", label: "x" }}
        contextPct={null} />));
    expect(host.querySelector('input[type="file"]')).toBeNull();
    expect(host.querySelector('button[aria-label="Attach a file or image"]')).toBeNull();
  });
});
