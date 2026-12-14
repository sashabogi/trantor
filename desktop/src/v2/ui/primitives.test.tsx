// @vitest-environment happy-dom
// #v2-F: the small primitives render their contract: names, tones, required labels, states.
import { act, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Avatar } from "./Avatar";
import { ProjectTile } from "./ProjectTile";
import { Chip } from "./Chip";
import { Button } from "./Button";
import { IconButton } from "./IconButton";
import { Ring } from "./Ring";
import { Seg } from "./Seg";
import { Section } from "./Section";
import { Kbd } from "./Kbd";
import { Toggle } from "./Toggle";
import { Checkbox } from "./Checkbox";
import { Select } from "./Select";
// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => { host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); });
const render = (node: ReactNode) => act(() => { root.render(node); });

describe("Avatar", () => {
  it("wears the vendor's mark when the seat has one, a monogram otherwise", () => {
    render(<Avatar name="operator" />);
    expect(host.querySelector('[role="img"]')?.textContent).toBe("OP");
    render(<Avatar name="orchestrator" llm="claude" />);
    expect(host.querySelector('[data-brand="Claude"]')).not.toBeNull();
    render(<Avatar name="codex-8" presence="needs-you" />);
    const img = host.querySelector('[role="img"]');
    expect(img?.querySelector('[data-brand="Codex"]')).not.toBeNull();
    expect(img?.getAttribute("aria-label")).toBe("codex-8, needs you");
    expect(host.querySelector('[data-presence="needs-you"]')).not.toBeNull();
  });

  it("has no dot without presence", () => {
    render(<Avatar name="orchestrator" />);
    expect(host.querySelector("[data-presence]")).toBeNull();
    expect(host.textContent).toBe("OR");
  });
});

describe("ProjectTile", () => {
  it("renders the project monogram, decorative, with an optional dot", () => {
    render(<ProjectTile name="example-project-c" dot="needs-you" />);
    const tile = host.querySelector('[data-project-tile="example-project-c"]');
    expect(tile?.textContent).toBe("EP");
    expect(tile?.getAttribute("aria-hidden")).toBe("true");
    expect(host.querySelector('[data-dot="needs-you"]')).not.toBeNull();
  });
});

describe("Chip", () => {
  it("carries its tone", () => {
    render(<Chip tone="warn">95%</Chip>);
    expect(host.querySelector('[data-tone="warn"]')?.textContent).toBe("95%");
  });
});

describe("Button", () => {
  it("is a real button that fires onClick", () => {
    const onClick = vi.fn();
    render(<Button variant="primary" onClick={onClick}>Add seat</Button>);
    const b = host.querySelector("button");
    expect(b?.getAttribute("type")).toBe("button");
    expect(b?.className).toContain("bg-[var(--v2-accent-solid)]");
    expect(b?.className).toContain("text-[var(--v2-on-accent)]");
    act(() => b?.click());
    expect(onClick).toHaveBeenCalledOnce();
  });

  it("disables with a reason in the hover title", () => {
    const onClick = vi.fn();
    render(<Button disabledReason="after the extension-host spike" onClick={onClick} title="Install">Install</Button>);
    const b = host.querySelector("button");
    expect(b?.disabled).toBe(true);
    expect(b?.title).toBe("after the extension-host spike");
    expect(host.querySelector(".v2-disabled-reason")?.textContent).toBe("after the extension-host spike");
    act(() => b?.click());
    expect(onClick).not.toHaveBeenCalled();
  });

  it("can keep the disabled reason out of inline layout while preserving title and aria-describedby", () => {
    const onClick = vi.fn();
    render(
      <div data-row>
        <Button disabledReason="Nothing to push" disabledReasonPlacement="tooltip" onClick={onClick} title="Push">Push</Button>
      </div>,
    );
    const row = host.querySelector("[data-row]")!;
    const b = row.querySelector("button")!;
    expect(row.children).toHaveLength(1);
    expect(host.querySelector(".v2-disabled-reason")).toBeNull();
    expect(b.disabled).toBe(true);
    expect(b.title).toBe("Nothing to push");
    const reasonId = b.getAttribute("aria-describedby") ?? "";
    const reason = document.getElementById(reasonId);
    expect(reason?.textContent).toBe("Nothing to push");
    expect(reason?.className).toContain("sr-only");
    expect(b.contains(reason)).toBe(false);
    act(() => b.click());
    expect(onClick).not.toHaveBeenCalled();
    render(<div data-row><Button disabledReason={null} disabledReasonPlacement="tooltip" title="Push">Push</Button></div>);
    expect(document.getElementById(reasonId)).toBeNull();
  });
});

describe("IconButton", () => {
  it("always has an aria-label and a title, and a badge when counted", () => {
    render(<IconButton label="Notifications, 6 need you" title="Notifications" badge={6}><svg /></IconButton>);
    const b = host.querySelector("button");
    expect(b?.getAttribute("aria-label")).toBe("Notifications, 6 need you");
    expect(b?.title).toBe("Notifications");
    expect(host.querySelector("[data-badge]")?.textContent).toBe("6");
  });

  it("hides a zero badge", () => {
    render(<IconButton label="Inbox" title="Inbox" badge={0}><svg /></IconButton>);
    expect(host.querySelector("[data-badge]")).toBeNull();
  });
});

describe("Ring", () => {
  it("prints the percent inside and stays accent below 75", () => {
    render(<Ring pct={48} />);
    const svg = host.querySelector("svg");
    expect(svg?.getAttribute("aria-label")).toBe("Context 48 percent used");
    expect(svg?.querySelector("text")?.textContent).toBe("48");
    expect(svg?.hasAttribute("data-warn")).toBe(false);
  });

  it("turns amber at 75 and clamps out-of-range values", () => {
    render(<Ring pct={75} />);
    expect(host.querySelector("svg")?.hasAttribute("data-warn")).toBe(true);
    render(<Ring pct={140} />);
    expect(host.querySelector("text")?.textContent).toBe("100");
  });
});

describe("Seg", () => {
  it("marks the selected option and reports a change", () => {
    const onChange = vi.fn();
    const options = [{ value: "a", label: "Alpha" }, { value: "b", label: "Beta" }] as const;
    render(<Seg label="Mode" options={options} value="a" onChange={onChange} />);
    expect(host.querySelector('[role="group"]')?.getAttribute("aria-label")).toBe("Mode");
    const [a, b] = [...host.querySelectorAll("button")];
    expect(a.getAttribute("aria-pressed")).toBe("true");
    expect(a.className).toContain("bg-[var(--v2-accent-solid)]");
    expect(a.className).toContain("text-[var(--v2-on-accent)]");
    expect(b.getAttribute("aria-pressed")).toBe("false");
    act(() => b.click());
    expect(onChange).toHaveBeenCalledWith("b");
  });
});

describe("Toggle, Checkbox and Select", () => {
  it("keeps the switch role, On/Off word and token-coloured knob", () => {
    const onToggle = vi.fn();
    render(<Toggle label="Notifications" on={false} onToggle={onToggle} />);
    const toggle = host.querySelector<HTMLButtonElement>('[role="switch"]');
    expect(toggle?.getAttribute("aria-checked")).toBe("false");
    expect(toggle?.getAttribute("aria-label")).toBe("Notifications");
    expect(host.querySelector("[data-switch-state]")?.textContent).toBe("Off");
    expect(toggle?.querySelector("span span")?.className).toContain("bg-[var(--v2-knob)]");
    act(() => toggle?.click());
    expect(onToggle).toHaveBeenCalledOnce();
    render(<Toggle label="Notifications" on onToggle={onToggle} disabled />);
    expect(host.querySelector<HTMLButtonElement>('[role="switch"]')?.disabled).toBe(true);
  });

  it("uses a labelled native checkbox with checked and disabled states", () => {
    const onChange = vi.fn();
    render(<Checkbox aria-label="Amend last commit" checked={false} onChange={onChange} />);
    const checkbox = host.querySelector<HTMLInputElement>('input[type="checkbox"]');
    expect(checkbox?.type).toBe("checkbox");
    checkbox?.focus();
    expect(document.activeElement).toBe(checkbox);
    act(() => checkbox?.click());
    expect(onChange).toHaveBeenCalledOnce();
    render(<Checkbox aria-label="Amend last commit" checked disabled readOnly />);
    const disabled = host.querySelector<HTMLInputElement>('input[type="checkbox"]');
    expect(disabled?.checked).toBe(true);
    expect(disabled?.disabled).toBe(true);
  });

  it("uses a native select and reports the chosen option", () => {
    const onChange = vi.fn();
    render(<Select aria-label="Open code in" value="vscode" onChange={onChange}><option value="vscode">VS Code</option><option value="zed">Zed</option></Select>);
    const select = host.querySelector<HTMLSelectElement>('select[aria-label="Open code in"]');
    expect(select?.value).toBe("vscode");
    act(() => {
      if (!select) return;
      select.value = "zed";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(onChange).toHaveBeenCalledOnce();
    render(<Select aria-label="Open code in" disabled><option>VS Code</option></Select>);
    expect(host.querySelector<HTMLSelectElement>('select[aria-label="Open code in"]')?.disabled).toBe(true);
  });
});

describe("Section and Kbd", () => {
  it("labels the section by its heading and renders actions", () => {
    render(<Section title="Seats" sub="3 live" actions={<button type="button">Add</button>}><p>body</p></Section>);
    const section = host.querySelector("section");
    const h2 = host.querySelector("h2");
    expect(section?.getAttribute("aria-labelledby")).toBe(h2?.id);
    expect(h2?.textContent).toBe("Seats");
    expect(host.textContent).toContain("3 live");
    expect(host.querySelector("header button")?.textContent).toBe("Add");
  });

  it("renders a kbd hint", () => {
    render(<Kbd>⌘K</Kbd>);
    expect(host.querySelector("kbd")?.textContent).toBe("⌘K");
  });
});


describe("S2 action states", () => {
  it("keeps the submit target focused and blocks clicks, keys and implicit submits while busy", () => {
    const submit = vi.fn();
    function Form() {
      const [busy, setBusy] = useState(false);
      return <form onSubmit={event => { event.preventDefault(); submit(); }}>
        <Button type="submit" busy={busy} busyLabel="Saving…" onClick={event => { event.preventDefault(); submit(); setBusy(true); }}>Save</Button>
      </form>;
    }
    render(<Form />);
    const button = host.querySelector("button")!;
    button.focus();
    act(() => button.click());
    expect(button.disabled).toBe(false);
    expect(button.getAttribute("aria-busy")).toBe("true");
    expect(document.activeElement).toBe(button);
    act(() => button.click());
    for (const key of ["Enter", " "]) {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      act(() => button.dispatchEvent(event));
      expect(event.defaultPrevented).toBe(true);
    }
    const event = new SubmitEvent("submit", { bubbles: true, cancelable: true });
    act(() => host.querySelector("form")!.dispatchEvent(event));
    expect(event.defaultPrevented).toBe(true);
    expect(submit).toHaveBeenCalledOnce();
  });

  it("retains all intent/size combinations and the deprecated secondary alias", () => {
    for (const variant of ["primary", "secondary", "quiet", "danger", "danger-confirm", "ghost"] as const) {
      for (const size of ["sm", "md", "lg"] as const) {
        render(<Button variant={variant} size={size}>Remove server</Button>);
        expect(host.querySelector("button")?.getAttribute("data-variant")).toBe(variant === "ghost" ? "secondary" : variant);
        expect(host.querySelector("button")?.getAttribute("data-size")).toBe(size);
      }
    }
  });

  it("keeps disabled reasons outside dimmed controls and linked to them", () => {
    render(<><Button disabledReason="Connect a project">Commit</Button><Toggle label="Sync" on={false} onToggle={() => undefined} disabledReason="Sign in" />
      <Checkbox label="Amend" disabledReason="No commits" /><Select label="Branch" disabledReason="No repository"><option>Main</option></Select></>);
    for (const field of host.querySelectorAll("button, input, select")) {
      const reason = document.getElementById(field.getAttribute("aria-describedby") ?? "");
      expect(reason?.textContent).toBeTruthy();
      expect(field.contains(reason)).toBe(false);
      expect(reason?.className).not.toContain("opacity-");
    }
  });

  it("renders passive status as a borderless noninteractive label with a redundant shape", () => {
    render(<Chip tone="bad">Failed</Chip>);
    const chip = host.querySelector<HTMLElement>("[data-tone]")!;
    expect(chip.tagName).toBe("SPAN");
    expect(chip.tabIndex).toBe(-1);
    expect(chip.style.border).toBe("");
    expect(chip.querySelector("svg")).not.toBeNull();
  });

  it.each([null, undefined, NaN, Infinity])("does not report missing metric %s as zero", pct => {
    render(<Ring pct={pct} />);
    expect(host.querySelector("svg")?.getAttribute("aria-label")).toBe("Context unavailable");
    expect(host.querySelector("text")?.textContent).toBe("?");
    expect(host.querySelectorAll("circle")).toHaveLength(1);
  });

  it.each([true, false])("blocks disabled segments in filled=%s mode", fill => {
    const change = vi.fn();
    render(<Seg label="Mode" fill={fill} options={[{ value: "a", label: "Alpha" }, { value: "b", label: "Beta", disabled: true, title: "Unavailable offline" }]} value="a" onChange={change} />);
    const button = host.querySelectorAll("button")[1];
    act(() => button.click());
    expect(change).not.toHaveBeenCalled();
    expect(button.disabled).toBe(true);
    expect(document.getElementById(button.getAttribute("aria-describedby") ?? "")?.textContent).toContain("Unavailable offline");
  });
});
