// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import inputScript from "../../src-tauri/src/browser/app_input.js?raw";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const run = (op: string, value: string, selector: string | null = null) =>
  JSON.parse(new Function("a", inputScript)({ op, value, selector }));
afterEach(() => { document.body.replaceChildren(); vi.restoreAllMocks(); });

describe("app input socket script", () => {
  it("updates React state through the native setter and emits input then change", async () => {
    function Form() {
      const [value, setValue] = useState("");
      return <><input value={value} onChange={e => setValue(e.target.value)} /><output>{value}</output></>;
    }
    const host = document.createElement("div"); document.body.append(host);
    const root = createRoot(host);
    await act(async () => root.render(<Form />));
    const input = host.querySelector("input")!; input.focus();
    const events: string[] = [];
    for (const type of ["input", "change"]) input.addEventListener(type, () => events.push(type));
    await act(async () => expect(run("app_type", "src/hello.ts").ok).toBe(true));
    expect(host.querySelector("output")!.textContent).toBe("src/hello.ts");
    expect(events).toEqual(["input", "change"]);
    await act(async () => root.unmount());
  });
  it("selects a textarea, preserves text and permits clearing", () => {
    document.body.innerHTML = '<input /><textarea id="target"></textarea>';
    document.querySelector("input")!.focus();
    expect(run("app_type", 'hello\n"world"', "#target").ok).toBe(true);
    expect(document.querySelector("textarea")!.value).toBe('hello\n"world"');
    expect(run("app_type", "", "#target").ok).toBe(true);
    expect(document.querySelector("textarea")!.value).toBe("");
  });
  it("never falls back when a selector is missing or invalid", () => {
    document.body.innerHTML = '<input value="unchanged" />';
    document.querySelector("input")!.focus();
    expect(run("app_type", "wrong", "#missing").error).toBe("not_found");
    expect(() => run("app_type", "wrong", "[")).toThrow();
    expect(document.querySelector("input")!.value).toBe("unchanged");
  });
  it.each(['<button></button>', '<input disabled />', '<input readonly />'])("rejects a noneditable target %s", html => {
    document.body.innerHTML = html;
    expect(run("app_type", "no", "body > *").ok).toBe(false);
  });
  it.each([{platform:'MacIntel', metaKey:true, ctrlKey:false}, {platform:'Linux x86_64', metaKey:false, ctrlKey:true}])("maps Mod on %s and bubbles both events", ({platform, metaKey, ctrlKey}) => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
    document.body.innerHTML = '<input />'; document.querySelector("input")!.focus();
    const events: KeyboardEvent[] = [];
    const listen = (e: Event) => { if (e instanceof KeyboardEvent) events.push(e); };
    window.addEventListener("keydown", listen); window.addEventListener("keyup", listen);
    try {
      expect(run("app_key", "Mod+N").ok).toBe(true);
      expect(events.map(e => e.type)).toEqual(["keydown", "keyup"]);
      for (const e of events) {
        expect(e).toMatchObject({key:"n", code:"KeyN", metaKey, ctrlKey});
        expect(e.target).toBe(document.activeElement);
      }
    } finally { window.removeEventListener("keydown", listen); window.removeEventListener("keyup", listen); }
  });
  it.each([['Enter', 'Enter'], ['Esc', 'Escape'], ['Ctrl+Shift+N', 'N']])("runs focused handlers for %s", (chord, key) => {
    document.body.innerHTML = '<input />'; const input = document.querySelector("input")!; input.focus();
    const handler = vi.fn(); input.addEventListener("keydown", handler);
    expect(run("app_key", chord).key).toBe(key);
    expect(handler).toHaveBeenCalledOnce();
  });
  it.each(['Bogus+N', '', 'Unknown'])('rejects invalid chord %s without events', chord => {
    const handler = vi.fn(); document.body.addEventListener("keydown", handler);
    expect(run("app_key", chord).ok).toBe(false);
    expect(handler).not.toHaveBeenCalled();
  });
});
