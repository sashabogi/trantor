// @vitest-environment happy-dom
import { act, useRef, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Menu, MenuItem, Submenu, menuPosition, useContextMenu } from "./Menu";
import { SplitButton } from "./SplitButton";
import { ChipMenu, ChoiceRow, MenuPanel } from "./ComposerMenu";
// SAFETY: React's act flag is a test-only global.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement;
let root: Root;
beforeEach(() => { host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); });
const render = (node: ReactNode) => act(() => root.render(node));
const key = (key: string, options = {}) => act(() => document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options })));
const select = vi.fn();
function Fixture({ context = false }: { context?: boolean }) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const menu = useContextMenu();
  return <><button ref={anchor} {...(context ? menu.triggerProps : {})} aria-haspopup="menu" aria-expanded={open || menu.open} onClick={() => setOpen(true)}>More</button>
    <Menu open={open || menu.open} onClose={() => { setOpen(false); menu.onClose(); }} anchorRef={anchor} point={menu.point} label="Actions">
      <MenuItem onSelect={select}>Alpha</MenuItem><MenuItem disabledReason="Connect first">Beta</MenuItem>
      <MenuItem kind="checkbox" checked closeOnSelect={false}>Checked</MenuItem>
      <Submenu label="More tools"><MenuItem>Nested tool</MenuItem></Submenu>
      <MenuItem destructive>Remove project</MenuItem>
    </Menu><button>Outside</button></>;
}
const openMenu = () => { const button = host.querySelector("button")!; button.focus(); act(() => button.click()); return button; };
describe("Menu", () => {
  it("navigates, typeaheads, announces checked state, explains unavailable actions and restores focus", () => {
    render(<Fixture />);
    const trigger = openMenu();
    expect(document.activeElement?.textContent).toBe("Checked");
    key("Home"); expect(document.activeElement?.textContent).toBe("Alpha");
    key("ArrowDown"); expect(document.activeElement?.textContent).toBe("Beta");
    expect(document.getElementById(document.activeElement?.getAttribute("aria-describedby") ?? "")?.textContent).toBe("Connect first");
    key("End"); expect(document.activeElement?.textContent).toBe("Remove project");
    key("a"); expect(document.activeElement?.textContent).toBe("Alpha");
    key("ArrowUp"); expect(document.activeElement?.textContent).toBe("Remove project");
    key("Escape"); expect(host.querySelector('[role="menu"]')).toBeNull(); expect(document.activeElement).toBe(trigger);
  });
  it("uses the native top layer so clipping ancestors and hover cards cannot cover it", () => {
    const originalShow = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "showPopover");
    const originalHide = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "hidePopover");
    const show = vi.fn(); const hide = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "showPopover", { configurable: true, value: show });
    Object.defineProperty(HTMLElement.prototype, "hidePopover", { configurable: true, value: hide });
    render(<Fixture />); openMenu(); expect(show).toHaveBeenCalledOnce();
    expect(host.querySelector('[role="menu"]')?.getAttribute("popover")).toBe("manual");
    key("Escape"); expect(host.querySelector('[role="menu"]')).toBeNull();
    expect(hide).not.toHaveBeenCalled();
    if (originalShow) Object.defineProperty(HTMLElement.prototype, "showPopover", originalShow); else Reflect.deleteProperty(HTMLElement.prototype, "showPopover");
    if (originalHide) Object.defineProperty(HTMLElement.prototype, "hidePopover", originalHide); else Reflect.deleteProperty(HTMLElement.prototype, "hidePopover");
  });
  it("keeps disabled actions inert and closes after a real activation", () => {
    const action = vi.fn();
    render(<Menu open onClose={action} label="Actions"><MenuItem disabledReason="Offline" onSelect={action}>Delete</MenuItem></Menu>);
    act(() => host.querySelector("button")!.click()); expect(action).not.toHaveBeenCalled();
    render(<Fixture />); openMenu();
    act(() => host.querySelector<HTMLElement>('[role="menuitem"]')!.click());
    expect(select).toHaveBeenCalled(); expect(host.querySelector('[role="menu"]')).toBeNull();
  });
  it.each(["ContextMenu", "F10"])("opens context actions with %s and omits unavailable rows", command => {
    render(<Fixture context />); host.querySelector("button")!.focus(); key(command, { shiftKey: command === "F10" });
    expect(host.querySelector('[role="menu"]')).not.toBeNull(); expect(host.textContent).not.toContain("Beta");
  });
  it("opens at a pointer and dismisses outside without activating an item", () => {
    select.mockClear(); render(<Fixture context />);
    act(() => host.querySelector("button")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 900, clientY: 600 })));
    act(() => document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })));
    expect(host.querySelector('[role="menu"]')).toBeNull(); expect(select).not.toHaveBeenCalled();
  });
  it("opens one submenu with Right, closes it with Left/Escape, and leaves its parent open", () => {
    render(<Fixture />); openMenu(); key("m"); key("ArrowRight");
    expect(host.querySelectorAll('[role="menu"]')).toHaveLength(2); expect(document.activeElement?.textContent).toBe("Nested tool");
    key("ArrowLeft"); expect(host.querySelectorAll('[role="menu"]')).toHaveLength(1); expect(document.activeElement?.textContent).toBe("More tools");
    key("ArrowRight"); key("Escape"); expect(host.querySelectorAll('[role="menu"]')).toHaveLength(1);
    key("Escape"); expect(host.querySelector('[role="menu"]')).toBeNull();
  });
  it("closes the whole menu chain after selecting a submenu action", () => {
    render(<Fixture />); const trigger = openMenu(); key("m"); key("ArrowRight");
    act(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.click(); });
    expect(host.querySelector('[role="menu"]')).toBeNull(); expect(document.activeElement).toBe(trigger);
  });
  it.each([[0, 0], [990, 0], [0, 790], [990, 790]])("keeps a 220×180 menu in view at edge %s,%s", (x, y) => {
    const anchor = new DOMRect(x, y, 10, 10);
    for (const point of [undefined, { x, y }]) {
      const placed = menuPosition(anchor, 220, 180, { width: 1000, height: 800 }, "left", "bottom", point);
      expect(placed.left).toBeGreaterThanOrEqual(8); expect(placed.left + 220).toBeLessThanOrEqual(992);
      expect(placed.top).toBeGreaterThanOrEqual(8); expect(placed.top + 180).toBeLessThanOrEqual(792);
    }
  });
  it("adapts split buttons and prevents duplicate primary actions while busy", () => {
    const action = vi.fn();
    render(<SplitButton label="Save" onPrimary={action} busy menuLabel="Save options" items={[{ label: "Save copy", onSelect: action }]} />);
    act(() => host.querySelector("button")!.click()); expect(action).not.toHaveBeenCalled();
    const trigger = host.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]')!;
    act(() => trigger.focus()); key("ArrowDown"); expect(document.activeElement?.textContent).toBe("Save copy"); key("Escape"); expect(document.activeElement).toBe(trigger);
  });
  it("leaves suggestion Escape with its text field so hidden matches cannot be accepted", () => {
    function Suggestions() {
      const [open, setOpen] = useState(true);
      return <><textarea autoFocus onKeyDown={event => { if (event.key === "Escape") setOpen(false); }} />
        {open && <MenuPanel label="Files"><ChoiceRow choice={{ label: "app.ts", value: "app.ts" }} current onPick={() => {}} /></MenuPanel>}</>;
    }
    render(<Suggestions />); key("Escape"); expect(host.querySelector('[role="menu"]')).toBeNull();
    expect(document.activeElement?.tagName).toBe("TEXTAREA");
  });
  it("shares composer choice keyboard handling while leaving suggestion focus in the field", () => {
    render(<ChipMenu label="Mode" title="Mode" group="mode" chip="Plan" menuLabel="Modes">{() => <ChoiceRow choice={{ label: "Plan", value: "plan" }} current onPick={() => {}} />}</ChipMenu>);
    openMenu(); expect(document.activeElement?.getAttribute("role")).toBe("menuitemradio"); key("Escape");
    render(<><textarea aria-label="Message" autoFocus /><MenuPanel label="Files"><ChoiceRow choice={{ label: "app.ts", value: "app.ts" }} current onPick={() => {}} /></MenuPanel></>);
    expect(document.activeElement?.tagName).toBe("TEXTAREA");
  });
});
