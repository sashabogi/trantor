// @vitest-environment happy-dom
import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { saveMode } from "../../shell/shellMode";
import { BottomPanel } from "../../ui/BottomPanel";
import { OPEN_KEY } from "../../ui/BottomPanel/state";
import { stubMemoryStorage } from "../../ui/memoryStorage.testkit";
import { useWorkspaceColumns } from "../Workspace/layoutState";
import { SideColumn } from "../Workspace/SideColumn";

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
