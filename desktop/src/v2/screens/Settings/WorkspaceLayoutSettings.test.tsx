// @vitest-environment happy-dom
import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getCommands } from "../../shell/commands";
import { readMode, saveMode } from "../../shell/shellMode";
import { BottomPanel } from "../../ui/BottomPanel";
import { OPEN_KEY } from "../../ui/BottomPanel/state";
import { stubMemoryStorage } from "../../ui/memoryStorage.testkit";
import { LEGACY_KEYS, readSizes, sizeKey, useWorkspaceColumns } from "../Workspace/layoutState";
import { SideColumn } from "../Workspace/SideColumn";
import { GeneralPage } from "./GeneralPages";
import { filterSections } from "./sections";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  stubMemoryStorage();
  vi.stubGlobal("innerWidth", 1600);
  vi.stubGlobal("innerHeight", 1000);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

function Columns({ project }: { project: string }) {
  const container = useRef<HTMLDivElement>(null);
  const open = { open: true, setOpen: () => {} };
  const { files, chat } = useWorkspaceColumns(project, container, open, open);
  return <div ref={container}>
    {(["left", "right"] as const).map(side =>
      <SideColumn key={side} side={side} frame={side === "left" ? files.frame : chat.frame} railWidth={40} icon={null}
        labels={{ column: side, resize: side, rail: side, drawer: side, expand: side, expandTitle: side }}>{side}</SideColumn>)}
    <BottomPanel project={project} terminal="shell" />
  </div>;
}

const sizes = () => [...host.querySelectorAll('[role="separator"]')].map(el => Number(el.getAttribute("aria-valuenow")));
function resize(label: string, key: string) {
  const handle = host.querySelector(`[role="separator"][aria-label="${label}"]`);
  if (!handle) throw new Error(`Missing ${label} handle`);
  act(() => { handle.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })); });
}

it("keeps both splitters and bottom height independent in Mixed, Developer and Orchestrator across remounts", () => {
  saveMode("developer");
  localStorage.setItem(OPEN_KEY, "true");
  act(() => root.render(<Columns project="one" />));
  resize("left", "ArrowRight");
  resize("right", "ArrowLeft");
  resize("Resize bottom panel", "ArrowUp");
  expect(sizes()).toEqual([256, 356, 236]);
  act(() => saveMode("mixed"));
  expect(sizes()).toEqual([240, 340, 220]);
  resize("left", "ArrowLeft");
  resize("right", "ArrowRight");
  resize("Resize bottom panel", "ArrowDown");
  act(() => root.render(<Columns project="two" />));
  expect(sizes()).toEqual([240, 340, 220]);
  act(() => root.render(null));
  act(() => root.render(<Columns project="one" />));
  expect(sizes()).toEqual([224, 324, 204]);
  act(() => saveMode("orchestrator"));
  expect(sizes()).toEqual([240, 340, 220]);
  act(() => saveMode("developer"));
  expect(sizes()).toEqual([256, 356, 236]);
});

function settings() {
  act(() => root.render(<><Columns project="one" /><GeneralPage query="workspace column widths" /></>));
}

function field(side: string) {
  const input = [...host.querySelectorAll("input")].find(el => el.labels?.[0]?.textContent?.startsWith(side));
  if (!input) throw new Error(`Missing ${side} width input`);
  return input;
}

function setWidth(side: string, width: string) {
  const input = field(side);
  act(() => {
    input.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, width);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  act(() => { input.blur(); });
}

it("finds the controls in General and updates only unsized columns in the selected mode", () => {
  expect(filterSections("workspace column widths").map(s => s.id)).toEqual(["general"]);
  localStorage.setItem(sizeKey("orchestrator", "one", "left"), "270");
  settings();
  setWidth("Left", "310");
  setWidth("Right", "425");
  expect(sizes()).toEqual([270, 425]);
  expect(readSizes("two", "orchestrator")).toEqual({ left: 310, chat: 425, bottom: 220 });
  expect(readSizes("two", "developer")).toEqual({ left: 240, chat: 340, bottom: 220 });
  act(() => { [...host.querySelectorAll("button")].find(el => el.textContent === "Mixed")?.click(); });
  expect(field("Right").value).toBe("340");
  setWidth("Right", "460");
  expect(readMode()).toBe("orchestrator");
  expect(sizes()).toEqual([270, 425]);
  act(() => root.render(null));
  saveMode("mixed");
  settings();
  expect(field("Right").value).toBe("460");
  expect(sizes()).toEqual([240, 460]);
  act(() => host.querySelector<HTMLButtonElement>('[aria-label="Reset right column default"]')?.click());
  expect(sizes()).toEqual([240, 340]);
});

it("resets a single splitter or the entire project to the mode defaults and preserves other modes", () => {
  saveMode("mixed");
  settings();
  setWidth("Left", "280");
  setWidth("Right", "410");
  resize("left", "ArrowRight");
  resize("right", "ArrowLeft");
  expect(sizes()).toEqual([296, 426]);
  act(() => { host.querySelector('[role="separator"][aria-label="left"]')?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); });
  expect(sizes()).toEqual([280, 426]);
  act(() => { getCommands().find(command => command.id === "view.resetLayout")?.run(); });
  expect(sizes()).toEqual([280, 410]);
  expect(readSizes("one", "developer")).toEqual({ left: 240, chat: 340, bottom: 220 });
});

it("clamps a wide default without persisting the clamp and prefers it over legacy globals", () => {
  settings();
  setWidth("Right", "700");
  act(() => { vi.stubGlobal("innerWidth", 960); window.dispatchEvent(new Event("resize")); });
  expect(sizes()[1]).toBeLessThan(700);
  expect(localStorage.getItem(sizeKey("orchestrator", "one", "chat"))).toBeNull();
  act(() => { vi.stubGlobal("innerWidth", 1600); window.dispatchEvent(new Event("resize")); });
  expect(sizes()).toEqual([240, 700]);
  localStorage.setItem(LEGACY_KEYS.chat, "440");
  expect(readSizes("two", "orchestrator").chat).toBe(700);
  expect(readSizes("two", "mixed").chat).toBe(440);
});

it("rejects invalid input and reports storage failures without changing the workspace", () => {
  settings();
  for (const width of ["", "319", "321.5"]) {
    setWidth("Right", width);
    expect(field("Right").getAttribute("aria-invalid")).toBe("true");
    expect(sizes()).toEqual([240, 340]);
  }
  vi.spyOn(localStorage, "setItem").mockImplementation(() => { throw new Error("blocked"); });
  setWidth("Right", "465");
  expect(host.textContent).toContain("Could not save this width");
  expect(sizes()).toEqual([240, 340]);
});

it("finishes a drag in the mode where it started even if the mode switches before pointer up", () => {
  saveMode("mixed");
  act(() => root.render(<Columns project="one" />));
  const handle = host.querySelector('[role="separator"][aria-label="left"]');
  act(() => { handle?.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, clientX: 240 })); });
  act(() => { window.dispatchEvent(new MouseEvent("pointermove", { clientX: 290 })); });
  expect(sizes()[0]).toBe(290);
  act(() => saveMode("developer"));
  act(() => { window.dispatchEvent(new MouseEvent("pointerup", { clientX: 300 })); });
  expect(sizes()[0]).toBe(240);
  act(() => saveMode("mixed"));
  expect(sizes()[0]).toBe(300);
});
