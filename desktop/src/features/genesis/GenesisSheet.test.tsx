// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PhysicalPosition } from "@tauri-apps/api/dpi";
import type { InvokeArgs } from "@tauri-apps/api/core";
import { GenesisSheet, type GenesisSheetDeps } from "./GenesisSheet";
import type { Inspection, Progress } from "./projectWizard";
// SAFETY: React's test environment flag is intentionally added to the global object.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const report: Inspection = { folder: "/work/harbor", name: "harbor", exists: true, isFolder: true, empty: false, git: "none", project: null, nameTaken: null, big: [{ path: "models", bytes: 1e9, patterns: ["models/"], partial: false }], restBytes: 71e6, files: [{ path: "README.md", bytes: 7000 }], sensitive: [".env"], incomplete: false };
let host: HTMLDivElement, root: Root;
let calls: { cmd: string; args?: InvokeArgs }[];
let inspection: Inspection;
let wakeFails: boolean;
let createFails: boolean;
let releaseNew: (() => void) | undefined;
let holdNew: boolean;
let drops: Parameters<GenesisSheetDeps["listenDrops"]>[0];
let progress: (event: Progress) => void;
const onClose = vi.fn(), onMade = vi.fn(), onCreated = vi.fn();
const deps: GenesisSheetDeps = {
  invoke: async <T,>(cmd: string, args?: InvokeArgs): Promise<T> => {
    calls.push({ cmd, args });
    let result: string | Inspection | null = null;
    if (cmd === "genesis_inspect") result = inspection;
    if (cmd === "genesis_choose_folder") result = "/work/harbor";
    if (cmd === "genesis_choose_file") result = "/outside/brief.md";
    if (cmd === "genesis_read_brief") result = "File contents";
    if (cmd === "project_new") {
      if (createFails) throw new Error("This project name is already taken.");
      if (holdNew) await new Promise<void>(resolve => { releaseNew = resolve; });
      result = JSON.stringify({ project: "harbor", name: "harbor", dir: "/work/harbor" });
    }
    if (cmd === "project_wake" && wakeFails) throw new Error("Claude is not signed in on this Mac");
    // SAFETY: each command above returns its declared fixture at the injected Tauri boundary.
    return result as T;
  },
  listenDrops: async handler => { drops = handler; return () => {}; },
  listenProgress: async handler => { progress = handler; return () => {}; },
};
beforeEach(async () => {
  calls = []; inspection = report; wakeFails = false; createFails = false; holdNew = false; releaseNew = undefined;
  onClose.mockClear(); onMade.mockClear(); onCreated.mockClear();
  host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host);
  await act(async () => root.render(<GenesisSheet devRoot="/work" deps={deps} onClose={onClose} onMade={onMade} onCreated={onCreated} />));
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); });
const button = (label: string) => {
  const found = [...host.querySelectorAll("button")].find(b => b.textContent?.startsWith(label));
  if (!found) throw new Error(`Missing ${label}`); return found;
};
const click = async (label: string) => { await act(async () => button(label).click()); };
const type = async (selector: string, value: string) => {
  const el = host.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!;
  await act(async () => {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const folder = async () => { await click("A folder on this Mac"); await click("Choose…"); };
const newIdea = async () => { await click("A new idea"); await type("#genesis-name", "harbor"); };
const start = async () => { await click("Continue"); await click("Continue"); await click("Start harbor"); };
describe("four drawn steps", () => {
  it("starts with only the question, moves focus and keeps entries on Back", async () => {
    expect(host.querySelector("input")).toBeNull();
    expect(document.activeElement?.textContent).toBe("Start a project");
    await newIdea(); await click("Continue"); await type("textarea", "  Read this.\n");
    await click("Continue"); await click("Back");
    expect(host.querySelector("textarea")?.value).toBe("  Read this.\n");
    expect(calls).toEqual([]);
    await click("Cancel"); expect(onClose).toHaveBeenCalledOnce();
  });
  it("inspects the actual folder, leaves out chosen patterns and sends the exact message with files", async () => {
    await folder(); expect(host.textContent).toContain("Left out, they look like keys or passwords: .env");
    await click("Continue"); await type("textarea", "  Read this.\n"); await click("README.md");
    await click("Continue"); await click("Start harbor");
    expect(calls.find(c => c.cmd === "project_new")?.args).toEqual({ args: { name: "harbor", folder: "/work/harbor", source: null, start: "folder", leaveOut: ["models/"], reviewBrief: "", permissions: "ask" } });
    expect(calls.find(c => c.cmd === "project_wake")?.args).toEqual({ project: "harbor", kickoff: "  Read this.\n", files: ["/work/harbor/README.md"], mode: "message" });
    expect(onMade).toHaveBeenCalledWith("harbor"); expect(onCreated).toHaveBeenCalledWith("harbor");
  });
  it("uses wait for an empty message and review only when checked", async () => {
    await newIdea(); await start();
    expect(calls.find(c => c.cmd === "project_wake")?.args).toMatchObject({ kickoff: "", mode: "wait" });
  });
  it("reads selected files only for an explicit crew review", async () => {
    await newIdea(); await click("Continue"); await click("Choose a file…");
    await act(async () => host.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
    await click("Continue"); expect(host.textContent).toContain("crew reviews"); await click("Start harbor");
    expect(calls.find(c => c.cmd === "project_new")?.args).toMatchObject({ args: { reviewBrief: "/outside/brief.md\nFile contents" } });
    expect(calls.find(c => c.cmd === "project_wake")?.args).toMatchObject({ mode: "review" });
  });
  it("clone derives its own folder and keeps permission choice", async () => {
    await click("A Git address"); await type("#genesis-address", "https://example.test/team/harbor.git");
    expect(host.querySelector<HTMLInputElement>("#genesis-folder")?.value).toBe("/work/harbor");
    await click("Continue"); await click("Continue");
    await act(async () => host.querySelector<HTMLInputElement>('input[value="bypass"]')!.click());
    await click("Start harbor");
    expect(calls.find(c => c.cmd === "project_new")?.args).toMatchObject({ args: { source: "https://example.test/team/harbor.git", start: "clone", permissions: "bypass" } });
  });
  it("refuses an existing project and opens it without mutation", async () => {
    inspection = { ...report, project: "harbor" }; await folder();
    expect(button("Continue").disabled).toBe(true); await click("Open harbor");
    expect(onCreated).toHaveBeenCalledWith("harbor"); expect(calls.some(c => c.cmd.startsWith("project_"))).toBe(false);
  });
  it("keeps completed steps and retries only the failed wake", async () => {
    wakeFails = true; await newIdea(); await start();
    expect(host.textContent).toContain("harbor is made, but its agent did not start");
    wakeFails = false; await click("Try again");
    expect(calls.filter(c => c.cmd === "project_new")).toHaveLength(1);
    expect(calls.filter(c => c.cmd === "project_wake")).toHaveLength(2);
    expect(onCreated).toHaveBeenCalledOnce();
  });
  it("closes during creation without cancelling background creation or stealing focus later", async () => {
    holdNew = true; await newIdea(); await start();
    await act(async () => progress({ project: "harbor", step: "git", state: "done" }));
    expect(host.textContent).toContain("Git repository made"); await click("Close");
    expect(onClose).toHaveBeenCalledOnce();
    await act(async () => releaseNew?.());
    expect(onMade).toHaveBeenCalledOnce(); expect(calls.some(c => c.cmd === "project_wake")).toBe(true);
    expect(onCreated).not.toHaveBeenCalled();
  });
  it("Escape closes without changing anything", async () => {
    await newIdea(); await act(async () => host.querySelector("form")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(onClose).toHaveBeenCalledOnce(); expect(calls).toEqual([]);
  });
  it("drops a folder on the question, a file on the message, and paste keeps the path", async () => {
    vi.spyOn(document, "elementFromPoint").mockImplementation(() => host.querySelector("form"));
    await act(async () => drops({ id: 1, event: "drop", payload: { type: "drop", paths: ["/work/harbor"], position: new PhysicalPosition(10, 10) } }));
    await click("Choose…"); await click("Continue");
    await act(async () => drops({ id: 2, event: "drop", payload: { type: "drop", paths: ["/outside/notes.md"], position: new PhysicalPosition(10, 10) } }));
    await type("textarea", "Keep my path");
    await act(async () => host.querySelector("textarea")!.dispatchEvent(new Event("paste", { bubbles: true })));
    expect(host.textContent).toContain("notes.md"); expect(host.querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked).toBe(false);
    await click("Continue"); await click("Start harbor");
    expect(calls.find(c => c.cmd === "project_new")?.args).toMatchObject({ args: { start: "folder", reviewBrief: "" } });
  });
});

describe("review regressions", () => {
  const beside = () => act(async () => { host.querySelector(".genesis-backdrop")!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); });
  it("closes from the backdrop only before anything has been entered", async () => {
    await beside(); expect(onClose).toHaveBeenCalledOnce(); onClose.mockClear();
    await newIdea(); await click("Continue"); await type("textarea", "Keep my written message");
    await beside(); expect(onClose).not.toHaveBeenCalled();
    expect(host.querySelector("textarea")?.value).toBe("Keep my written message");
    await click("Back"); await click("Back"); await click("A Git address");
    await beside(); expect(onClose).not.toHaveBeenCalled();
    await click("Cancel"); expect(onClose).toHaveBeenCalledOnce();
  });
  it("switches away from a chosen folder without filling a new idea or clone", async () => {
    await folder(); await click("Back"); await click("A new idea");
    expect(host.querySelector<HTMLInputElement>("#genesis-folder")?.value).toBe("");
    expect(button("Continue").disabled).toBe(true);
    await type("#genesis-name", "bedtime");
    expect(host.querySelector<HTMLInputElement>("#genesis-folder")?.value).toBe("/work/bedtime");
    await click("Back"); await click("A Git address"); await type("#genesis-address", "https://example.test/my-site.git");
    expect(host.querySelector<HTMLInputElement>("#genesis-name")?.value).toBe("my-site");
    expect(host.querySelector<HTMLInputElement>("#genesis-folder")?.value).toBe("/work/my-site");
    await click("Back"); await click("A folder on this Mac");
    expect(host.querySelector<HTMLInputElement>("#genesis-folder")?.value).toBe("/work/harbor");
  });
  it("returns to step 2 after an edited name is refused and preserves the message and files", async () => {
    await folder(); await type("#genesis-name", "taken"); await click("Continue");
    await type("textarea", "Keep my message exactly"); await click("README.md"); await click("Continue");
    createFails = true; await click("Start taken");
    expect(host.textContent).toContain("This project name is already taken.");
    await click("Back");
    expect(host.querySelector("h2")?.textContent).toBe("Your folder");
    expect(host.querySelector<HTMLInputElement>("#genesis-name")?.value).toBe("taken");
    expect(host.querySelector<HTMLInputElement>("#genesis-folder")?.value).toBe("/work/harbor");
    await type("#genesis-name", "available"); await click("Continue");
    expect(host.querySelector("textarea")?.value).toBe("Keep my message exactly");
    expect(host.querySelector('[aria-label="Remove README.md"]')).not.toBeNull();
    await click("Continue"); createFails = false; wakeFails = true; await click("Start available");
    expect(calls.filter(c => c.cmd === "project_new").slice(-1)[0]?.args).toMatchObject({ args: { name: "available", folder: "/work/harbor" } });
    expect([...host.querySelectorAll("button")].some(b => b.textContent === "Back")).toBe(false);
  });
  it("uses the same relative attachment name in message, last look and progress", async () => {
    inspection = { ...report, files: [{ path: "app/HANDOFF.md", bytes: 7000 }] };
    await folder(); await click("Continue"); await type("textarea", "Read this"); await click("app/HANDOFF.md");
    expect(host.querySelector('[aria-label="Remove app/HANDOFF.md"]')).not.toBeNull();
    await click("Continue"); expect(host.textContent).toContain("your message and app/HANDOFF.md");
    holdNew = true; await click("Start harbor");
    expect(host.textContent).toContain("With your message and app/HANDOFF.md");
    await act(async () => releaseNew?.());
  });
});
