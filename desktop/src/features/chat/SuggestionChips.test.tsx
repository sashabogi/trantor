// @vitest-environment happy-dom
//
// The bounce assertion (#5929): the chips row is really MOUNTED — buttons with the chip labels
// and tooltips, above-the-composer placement owned by Chat, pick and dismiss wired.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SuggestionChips } from "./SuggestionChips";

// SAFETY: React's act() reads this flag off globalThis; the cast adds the one key TS does not know
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("SuggestionChips", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it("mounts a button per chip with its tooltip, and a dismiss control", () => {
    act(() => root.render(
      <SuggestionChips
        suggestions={[{ text: "push it" }, { text: "1", tooltip: "Land the tab strip first" }]}
        onPick={() => {}}
        onDismiss={() => {}}
      />,
    ));
    const row = host.querySelector('[data-testid="suggestion-chips"]')!;
    expect(row).not.toBeNull();
    const buttons = [...row.querySelectorAll("button")];
    expect(buttons[buttons.length - 1]?.getAttribute("aria-label")).toBe("Hide suggestions");
    expect(buttons[buttons.length - 1]?.querySelector("svg.v2-icon")).not.toBeNull();
    expect(buttons.map(b => b.textContent)).toEqual(["push it", "1", ""]);
    expect(buttons[1].title).toBe("Land the tab strip first");
  });

  it("the lead-in echoes the ask when given, and says 'suggested' otherwise (#6702)", () => {
    act(() => root.render(
      <SuggestionChips
        suggestions={[{ text: "yes", tooltip: "Want me to verify those handoff cards?", ask: "Want me to verify those handoff cards?" }]}
        leadIn="Want me to verify those handoff cards?"
        onPick={() => {}}
        onDismiss={() => {}}
      />,
    ));
    const lead = host.querySelector('[data-testid="suggestion-lead-in"]')!;
    expect(lead.textContent).toBe("Want me to verify those handoff cards?");
    expect(host.querySelector("button")!.title).toBe("Want me to verify those handoff cards?");

    act(() => root.render(<SuggestionChips suggestions={[{ text: "push it" }]} onPick={() => {}} onDismiss={() => {}} />));
    expect(host.querySelector('[data-testid="suggestion-lead-in"]')!.textContent).toBe("suggested");
  });

  it("a chip click reports exactly its text; dismiss reports dismissal", () => {
    const onPick = vi.fn();
    const onDismiss = vi.fn();
    act(() => root.render(
      <SuggestionChips suggestions={[{ text: "push it" }]} onPick={onPick} onDismiss={onDismiss} />,
    ));
    const buttons = [...host.querySelectorAll("button")];
    act(() => { buttons[0].click(); });
    act(() => { buttons[1].click(); });
    expect(onPick).toHaveBeenCalledWith("push it");
    expect(onDismiss).toHaveBeenCalled();
  });
});
