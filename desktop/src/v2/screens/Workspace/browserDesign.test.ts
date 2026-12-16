// @vitest-environment happy-dom
import script from "../../../../src-tauri/src/browser/design_mode.js?raw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadDesignSettings, saveDesignSettings, makeDesignCard, type DesignCapture } from "./browserDesign";

type Picker = { capture: DesignCapture & { rect: {x: number; y: number; w: number; h: number} } | null; stop: () => void };
declare global { interface Window { __trantorDesignMode?: Picker } }
const picker = () => window.__trantorDesignMode;
beforeEach(() => { const storage = new Map<string, string>(); vi.stubGlobal("localStorage", { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v) }); document.body.innerHTML = ""; });
afterEach(() => { picker()?.stop(); vi.restoreAllMocks(); });
function element() {
  const button = document.createElement("button");
  button.textContent = "Save";
  button.style.cssText = "color: red; display: flex; padding: 8px";
  document.body.append(button);
  vi.spyOn(button, "getBoundingClientRect").mockReturnValue({x: 10, y: 20, left: 10, top: 20, right: 110, bottom: 60, width: 100, height: 40, toJSON: () => ({})});
  return button;
}
describe("Design Mode page capture", () => {
  it("highlights without modifying the target, blocks its action, captures HTML, CSS and bounds, and cleans up", () => {
    const el = element(); const action = vi.fn(); el.addEventListener("click", action);
    const html = el.outerHTML;
    window.eval(script);
    el.dispatchEvent(new MouseEvent("pointermove", {bubbles: true}));
    expect(document.documentElement.lastElementChild?.getAttribute("style")).toContain("100px");
    el.click();
    expect(action).not.toHaveBeenCalled();
    expect(picker()?.capture).toMatchObject({html, css: {color: "red", display: "flex", "padding-top": "8px"}, rect: {x: 10, y: 20, w: 100, h: 40}});
    picker()?.stop(); el.click(); expect(action).toHaveBeenCalledOnce(); expect(picker()).toBeUndefined();
  });
  it("trims large HTML and reports no source when the framework exposes none", () => {
    const el = element(); el.textContent = "x".repeat(20000); window.eval(script); el.click();
    expect(picker()?.capture?.html).toHaveLength(16000);
    expect(picker()?.capture).toMatchObject({truncated: true, source: null});
  });
  it("reads local React source metadata", () => {
    const el = element();
    Object.assign(el, {__reactFiber$test: {_debugSource: {fileName: "/src/Button.tsx", lineNumber: 12}}});
    window.eval(script); el.click();
    expect(picker()?.capture?.source).toEqual({file: "/src/Button.tsx", line: 12});
  });
  it("reads exposed Vite inspector locations without inventing source maps", () => {
    const el = element(); el.setAttribute("data-v-inspector", "/src/Button.vue:12:4");
    window.eval(script); el.click();
    expect(picker()?.capture?.source).toEqual({file: "/src/Button.vue", line: 12});
  });
  it("keeps settings project scoped", () => {
    saveDesignSettings("a", {enabled: true, recipient: "codex-1:a"});
    expect(loadDesignSettings("a")).toEqual({enabled: true, recipient: "codex-1:a"});
    expect(loadDesignSettings("b")).toEqual({enabled: false, recipient: ""});
  });
});
describe("Design Mode cards", () => {
  const capture: DesignCapture = {url: "http://localhost:5173", html: "<button>Save</button>", truncated: false, css: {color: "red"}, source: {file: "/src/Button.tsx", line: 12}, path: "/tmp/browser-shots/shot.png"};
  it("files an unassigned card with screenshot, element, note and a drill", async () => {
    const addCard = vi.fn().mockResolvedValue({id: 42});
    await makeDesignCard({addCard}, "trantor", capture, "Make Save bigger");
    expect(addCard).toHaveBeenCalledWith({ project: "trantor", title: "Make Save bigger", note: expect.stringContaining(capture.path), drill: expect.stringContaining(capture.url) });
    const input = addCard.mock.calls[0][0];
    expect(input.assignee).toBeUndefined();
    for (const part of [capture.html, '"color": "red"', "/src/Button.tsx:12", capture.url]) expect(input.note).toContain(part);
  });
  it("requires a note and surfaces creation failures", async () => {
    const addCard = vi.fn().mockRejectedValue(new Error("offline"));
    await expect(makeDesignCard({addCard}, "p", capture, "")).rejects.toThrow("Describe");
    expect(addCard).not.toHaveBeenCalled();
    await expect(makeDesignCard({addCard}, "p", capture, "Fix Save")).rejects.toThrow("offline");
  });
});
