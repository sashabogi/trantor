// @vitest-environment happy-dom
// Bottom panel frame: real storage, pointer and keyboard events; only tab bodies are fixtures (#14071).
import { act, useRef, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sizeKey, useWorkspaceColumns } from "../../screens/Workspace/layoutState";
import { getCommands } from "../../shell/commands";
import { MODE_KEY, saveMode } from "../../shell/shellMode";
import { getPanelSlot, panelAvailable, togglePanel } from "../../shell/panelSlots";
import { BottomPanel } from "./index";
import { ACTIVE_TAB_KEY, MAXIMISED_KEY, OPEN_KEY } from "./state";

// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const TERMINAL = <div data-testid="terminal-body">Terminal body</div>;
const OUTPUT = <div data-testid="output-body">Output body</div>;
const PROBLEMS = <div data-testid="problems-body">Problems body</div>;
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  const mem = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => mem.get(key) ?? null,
    setItem: (key: string, value: string) => { mem.set(key, value); },
    removeItem: (key: string) => { mem.delete(key); },
    clear: () => mem.clear(), key: () => null, length: 0,
  });
  localStorage.setItem(MODE_KEY, "developer");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
  vi.unstubAllGlobals();
});

async function mountPanel(props?: { terminal?: ReactNode; output?: ReactNode; problems?: ReactNode }) {
  await act(async () => {
    root.render(<BottomPanel project="trantor" {...(props ?? { terminal: TERMINAL, output: OUTPUT, problems: PROBLEMS })} />);
  });
}

async function remountPanel() {
  await act(async () => { root.unmount(); });
  root = createRoot(host);
  await mountPanel();
}

const panel = () => host.querySelector<HTMLElement>('section[aria-label="Bottom panel"]');
const byLabel = (label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
const tab = (label: string) => [...host.querySelectorAll<HTMLButtonElement>('button[role="tab"]')].find(element => element.textContent === label);
const handle = () => host.querySelector<HTMLElement>('[role="separator"][aria-label="Resize bottom panel"]');
const click = (element: Element | null | undefined) => act(async () => { if (element instanceof HTMLElement) element.click(); });
const ctrlBacktick = () => act(async () => {
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "`", code: "Backquote", ctrlKey: true, bubbles: true }));
});
const arrow = (key: string) => act(async () => {
  handle()?.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
});
const pointer = (type: string, clientY: number, target: EventTarget) => act(async () => {
  target.dispatchEvent(new MouseEvent(type, { bubbles: true, clientY }));
});

describe("rendering", () => {
  it("renders neither the panel nor a toggle without bodies, and registers no panel slot", async () => {
    await mountPanel({});
    expect(panel()).toBeNull();
    expect(byLabel("Open bottom panel")).toBeNull();
    expect(panelAvailable("bottom")).toBe(false);
    await ctrlBacktick();
    expect(panel()).toBeNull();
    expect(localStorage.getItem(OPEN_KEY)).toBeNull();
  });

  it("opens in Developer mode with test bodies and filters empty tabs", async () => {
    await mountPanel();
    expect(panel()).not.toBeNull();
    expect(tab("Terminal")?.getAttribute("aria-selected")).toBe("true");
    expect(host.querySelector('[data-testid="terminal-body"]')).not.toBeNull();
    await act(async () => { root.render(<BottomPanel project="trantor" output={OUTPUT} />); });
    expect(tab("Terminal")).toBeUndefined();
    expect(tab("Output")?.getAttribute("aria-selected")).toBe("true");
    expect(host.querySelector('[data-testid="output-body"]')).not.toBeNull();
  });

  it("starts closed in Orchestrator mode and honours a saved closed Developer choice", async () => {
    localStorage.removeItem(MODE_KEY);
    await mountPanel();
    expect(panel()).toBeNull();
    // #14512: no open button rides the closed panel; the chord and the top bar bring it back.
    expect(byLabel("Open bottom panel")).toBeNull();
    await ctrlBacktick();
    expect(panel()).not.toBeNull();
    await act(async () => { root.unmount(); });
    localStorage.setItem(MODE_KEY, "developer");
    localStorage.setItem(OPEN_KEY, "false");
    root = createRoot(host);
    await mountPanel();
    expect(panel()).toBeNull();
  });
});

describe("the shell's bottom panel slot (#14512)", () => {
  it("registers while mounted and the top bar's togglePanel drives it", async () => {
    await mountPanel();
    expect(getPanelSlot("bottom")?.open).toBe(true);
    await act(async () => { togglePanel("bottom"); });
    expect(panel()).toBeNull();
    expect(getPanelSlot("bottom")?.open).toBe(false);
    await act(async () => { togglePanel("bottom"); });
    expect(panel()).not.toBeNull();
    expect(localStorage.getItem(OPEN_KEY)).toBe("true");
    await act(async () => { root.unmount(); });
    expect(panelAvailable("bottom")).toBe(false);
  });
});

describe("controls", () => {
  it("toggles with Ctrl+backtick from the window", async () => {
    await mountPanel();
    await ctrlBacktick();
    expect(panel()).toBeNull();
    expect(localStorage.getItem(OPEN_KEY)).toBe("false");
    await ctrlBacktick();
    expect(panel()).not.toBeNull();
    expect(localStorage.getItem(OPEN_KEY)).toBe("true");
  });

  it("switches tabs and labels every icon button", async () => {
    await mountPanel();
    await click(tab("Output"));
    expect(tab("Output")?.getAttribute("aria-selected")).toBe("true");
    expect(host.querySelector('[data-testid="output-body"]')).not.toBeNull();
    expect(localStorage.getItem(ACTIVE_TAB_KEY)).toBe("output");
    await click(tab("Problems"));
    expect(tab("Problems")?.getAttribute("aria-selected")).toBe("true");
    expect(host.querySelector('[data-testid="problems-body"]')).not.toBeNull();
    expect(localStorage.getItem(ACTIVE_TAB_KEY)).toBe("problems");
    for (const label of ["Maximise bottom panel", "Close bottom panel"]) {
      expect(byLabel(label)?.title, label).not.toBe("");
    }
    await click(byLabel("Close bottom panel"));
    expect(panel()).toBeNull();
    // #14512: the closed panel is gone entirely; the slot reports it so the cluster can say so.
    expect(byLabel("Open bottom panel")).toBeNull();
    expect(getPanelSlot("bottom")?.open).toBe(false);
  });

  it("maximises inside its parent and restores the previous height", async () => {
    await mountPanel();
    // SAFETY: #14250 wraps the panel in a frame div that owns the height; the maximised section still fills the column.
    const frame = () => host.querySelector<HTMLElement>('section[aria-label="Bottom panel"]')?.parentElement ?? undefined;
    const originalHeight = frame()?.style.height;
    await click(byLabel("Maximise bottom panel"));
    expect(panel()?.className).toContain("absolute inset-0");
    expect(frame()?.style.height).toBe("");
    expect(localStorage.getItem(MAXIMISED_KEY)).toBe("true");
    expect(handle()).toBeNull();
    await remountPanel();
    expect(byLabel("Restore bottom panel")).not.toBeNull();
    expect(panel()?.className).toContain("absolute inset-0");
    await click(byLabel("Restore bottom panel"));
    expect(frame()?.style.height).toBe(originalHeight);
    expect(localStorage.getItem(MAXIMISED_KEY)).toBe("false");
  });

  it("#14250: the panel is a rounded bordered pane and its splitter fills the 6px gap above it", async () => {
    await mountPanel();
    const pane = panel();
    expect(pane?.className).toContain("rounded-lg");
    expect(pane?.className).toContain("border border-[var(--v2-edge)]");
    expect(pane?.className).not.toContain("border-t");
    expect(handle()?.className).toContain("-top-[6px]");
    expect(handle()?.className).toContain("h-[6px]");
    // #14512: closed renders no slim strip of its own — the top bar's bottom toggle is the affordance.
    await click(byLabel("Close bottom panel"));
    expect(panel()).toBeNull();
    expect(host.querySelector('[aria-label="Open bottom panel"]')).toBeNull();
    expect(host.children.length).toBe(0);
  });
});

describe("resizing and persistence", () => {
  it("uses arrow keys and clamps between 120px and the height that leaves the editor 240px (#14618)", async () => {
    // SAFETY: the panel's column clamp reads only the rectangle's height.
    vi.spyOn(host, "getBoundingClientRect").mockReturnValue({ height: 1000 } as DOMRect);
    await mountPanel();
    await arrow("ArrowUp");
    expect(handle()?.getAttribute("aria-valuenow")).toBe("236");
    expect(localStorage.getItem(sizeKey("developer", "trantor", "bottom"))).toBe("236");
    for (let i = 0; i < 40; i++) await arrow("ArrowUp");
    expect(handle()?.getAttribute("aria-valuenow")).toBe("754");
    for (let i = 0; i < 60; i++) await arrow("ArrowDown");
    expect(handle()?.getAttribute("aria-valuenow")).toBe("120");
  });

  it("drags its top edge and restores open state, tab and size after a remount", async () => {
    // SAFETY: the panel's column clamp reads only the rectangle's height.
    vi.spyOn(host, "getBoundingClientRect").mockReturnValue({ height: 1000 } as DOMRect);
    await mountPanel();
    // SAFETY: the panel was mounted open, so its resize handle exists.
    await pointer("pointerdown", 500, handle() as HTMLElement);
    await pointer("pointermove", 400, window);
    await pointer("pointerup", 400, window);
    expect(handle()?.getAttribute("aria-valuenow")).toBe("320");
    expect(localStorage.getItem(sizeKey("developer", "trantor", "bottom"))).toBe("320");
    await click(tab("Output"));
    await click(byLabel("Close bottom panel"));
    await remountPanel();
    expect(panel()).toBeNull();
    // #14512: the chord opens it again; the open button is gone with the closed strip.
    await ctrlBacktick();
    expect(handle()?.getAttribute("aria-valuenow")).toBe("320");
    expect(tab("Output")?.getAttribute("aria-selected")).toBe("true");
  });
});

function WorkspaceGeometry({ project }: { project: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useWorkspaceColumns(project, ref, { open: true, setOpen: () => {} }, { open: true, setOpen: () => {} });
  return <div ref={ref}><BottomPanel project={project} terminal={TERMINAL} /></div>;
}

describe("scoped bottom geometry (#14618)", () => {
  it("migrates once and restores different projects and layouts without remounting", async () => {
    localStorage.setItem("trantor.v2.bottomPanel.height", "300");
    await mountPanel();
    expect(handle()?.getAttribute("aria-valuenow")).toBe("300");
    await arrow("ArrowUp");
    localStorage.setItem("trantor.v2.bottomPanel.height", "400");
    await act(async () => { root.render(<BottomPanel project="other" terminal={TERMINAL} />); });
    expect(handle()?.getAttribute("aria-valuenow")).toBe("400");
    await mountPanel();
    expect(handle()?.getAttribute("aria-valuenow")).toBe("316");
    await act(async () => { saveMode("orchestrator"); });
    expect(handle()?.getAttribute("aria-valuenow")).toBe("400");
    await arrow("ArrowDown");
    await act(async () => { saveMode("developer"); });
    expect(handle()?.getAttribute("aria-valuenow")).toBe("316");
    expect(localStorage.getItem(sizeKey("orchestrator", "trantor", "bottom"))).toBe("384");
  });

  it("double-click resets only bottom and Reset layout resets all three in the current scope", async () => {
    for (const dim of ["left", "chat", "bottom"] as const) {
      localStorage.setItem(sizeKey("developer", "trantor", dim), "400");
      localStorage.setItem(sizeKey("orchestrator", "trantor", dim), "450");
      localStorage.setItem(sizeKey("developer", "other", dim), "500");
    }
    await act(async () => { root.render(<WorkspaceGeometry project="trantor" />); });
    await act(async () => { handle()?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); });
    expect(handle()?.getAttribute("aria-valuenow")).toBe("220");
    expect(localStorage.getItem(sizeKey("developer", "trantor", "left"))).toBe("400");
    await arrow("ArrowUp");
    const reset = getCommands().find(command => command.id === "view.resetLayout");
    expect(reset).toBeDefined();
    await act(async () => { reset?.run(); });
    expect(handle()?.getAttribute("aria-valuenow")).toBe("220");
    for (const [dim, value] of [["left", 240], ["chat", 340], ["bottom", 220]] as const) {
      expect(localStorage.getItem(sizeKey("developer", "trantor", dim))).toBe(String(value));
      expect(localStorage.getItem(sizeKey("orchestrator", "trantor", dim))).toBe("450");
      expect(localStorage.getItem(sizeKey("developer", "other", dim))).toBe("500");
    }
  });

  it("reclamps on container resize and restores the desired height without saving the clamp", async () => {
    // Other children (the tab strip) observe their own size too, so every observer callback is kept and fired.
    const observers: Array<() => void> = [];
    const resize = () => observers.forEach(callback => callback());
    let columnHeight = 1000;
    // SAFETY: the resize observer reads only the column rectangle’s height.
    vi.spyOn(host, "getBoundingClientRect").mockImplementation(() => ({ height: columnHeight } as DOMRect));
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: () => void) { observers.push(callback); }
      observe() {}
      disconnect() {}
    });
    localStorage.setItem(sizeKey("developer", "trantor", "bottom"), "500");
    await mountPanel();
    expect(handle()?.getAttribute("aria-valuenow")).toBe("500");
    columnHeight = 600;
    await act(async () => { resize(); });
    expect(handle()?.getAttribute("aria-valuenow")).toBe("354");
    expect(localStorage.getItem(sizeKey("developer", "trantor", "bottom"))).toBe("500");
    columnHeight = 1000;
    await act(async () => { window.dispatchEvent(new Event("resize")); });
    expect(handle()?.getAttribute("aria-valuenow")).toBe("500");
  });
});
