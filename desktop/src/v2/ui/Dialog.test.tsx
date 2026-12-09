// @vitest-environment happy-dom
import { act, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Dialog } from "./Dialog";
import { Input } from "./Input";
import { Button } from "./Button";
import { Menu, MenuItem } from "./Menu";
import { WhatsNewSheet } from "../shell/WhatsNew";
// SAFETY: React's act flag is a test-only global.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement;
let root: Root;
let outside: HTMLButtonElement;
beforeEach(() => {
  host = document.createElement("div"); outside = document.createElement("button"); outside.textContent = "Launch";
  document.body.append(outside, host); outside.focus(); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); outside.remove(); });
const render = (node: ReactNode) => act(() => root.render(node));
const key = (key: string, options = {}) => act(() => document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options })));
function Form() {
  const [open, setOpen] = useState(true);
  const [error, setError] = useState("");
  return <Dialog open={open} title="Add server" dirty onClose={() => setOpen(false)} renderFooter={close => <Button onClick={close}>Cancel</Button>}>
    <form onSubmit={event => { event.preventDefault(); setError("Use an HTTPS URL"); }}>
      <Input label="Server URL" defaultValue="http://local" error={error} />
      <Button type="submit">Add server</Button>
    </form>
  </Dialog>;
}
describe("Dialog", () => {
  it("contains tab/focus, makes the background inert and restores the trigger", () => {
    render(<Dialog title="Edit" onClose={() => render(null)} footer={<Button>Save</Button>}><Input label="Name" /></Dialog>);
    const field = host.querySelector("input"); expect(document.activeElement).toBe(field); expect(outside.inert).toBe(true);
    key("Tab", { shiftKey: true }); expect(document.activeElement?.textContent).toBe("Save");
    key("Tab"); expect(document.activeElement).toBe(field);
    act(() => outside.focus()); expect(host.contains(document.activeElement)).toBe(true);
    key("Escape"); expect(host.querySelector('[role="dialog"]')).toBeNull(); expect(outside.inert).toBe(false); expect(document.activeElement).toBe(outside);
  });
  it("focuses Cancel for loss, ignores background Enter and does not dismiss on backdrop click", () => {
    render(<Dialog title="Remove server?" destructive onClose={() => render(null)} footer={<><Button>Cancel</Button><Button variant="danger-confirm">Remove server</Button></>}><p>Saved credentials will be deleted.</p></Dialog>);
    expect(document.activeElement?.textContent).toBe("Cancel");
    const dialog = host.querySelector<HTMLElement>('[role="alertdialog"]')!;
    const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    act(() => dialog.dispatchEvent(enter)); expect(enter.defaultPrevented).toBe(true);
    act(() => dialog.parentElement!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })));
    expect(host.querySelector('[role="alertdialog"]')).not.toBeNull();
    key("Escape"); expect(host.querySelector('[role="alertdialog"]')).toBeNull();
  });
  it("preserves invalid input, focuses the error, and confirms dirty Cancel without losing the draft", async () => {
    render(<Form />);
    await act(async () => host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(host.querySelector("input")?.value).toBe("http://local"); expect(document.activeElement).toBe(host.querySelector("input"));
    expect(host.querySelector("input")?.getAttribute("aria-invalid")).toBe("true");
    act(() => [...host.querySelectorAll("button")].find(button => button.textContent === "Cancel")!.click());
    expect(host.querySelector('[role="alertdialog"]')).not.toBeNull(); expect(document.activeElement?.textContent).toBe("Keep editing");
    key("Escape"); expect(host.querySelector('[role="alertdialog"]')).toBeNull(); expect(host.querySelector("input")?.value).toBe("http://local");
    key("Escape"); act(() => [...host.querySelectorAll("button")].find(button => button.textContent === "Discard changes")!.click());
    expect(host.querySelector('[role="dialog"]')).toBeNull(); expect(outside.inert).toBe(false); expect(document.activeElement).toBe(outside);
  });
  it("dismisses only the menu before its containing dialog", () => {
    function Nested() {
      const [open, setOpen] = useState(true);
      const [menu, setMenu] = useState(false);
      return <Dialog open={open} title="Edit" onClose={() => setOpen(false)}><div>
        <button aria-haspopup="menu" onClick={() => setMenu(true)}>More</button>
        <Menu open={menu} label="Tools" onClose={() => setMenu(false)}><MenuItem>Copy</MenuItem></Menu>
      </div></Dialog>;
    }
    render(<Nested />); act(() => host.querySelector("button")!.click());
    key("Escape"); expect(host.querySelector('[role="menu"]')).toBeNull(); expect(host.querySelector('[role="dialog"]')).not.toBeNull();
    key("Escape"); expect(host.querySelector('[role="dialog"]')).toBeNull();
  });
  it("gives the release notes sheet the shared modal behavior", () => {
    render(<WhatsNewSheet title="What's new" md="## Changes\n- Shared dialogs" onClose={() => render(null)} />);
    expect(host.querySelector('[role="dialog"]')?.getAttribute("aria-modal")).toBe("true");
    expect(document.activeElement?.textContent).toBe("Close"); expect(host.textContent).toContain("Shared dialogs");
    expect(host.querySelector("[data-whats-new]")?.getAttribute("aria-label")).toBe("What's new");
    expect(host.querySelector("[data-whats-new] button")?.textContent).toBe("Close");
    key("Escape"); expect(document.activeElement).toBe(outside);
  });
});
