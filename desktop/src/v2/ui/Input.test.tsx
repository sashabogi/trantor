// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Input, Textarea } from "./Input";
// SAFETY: React's act flag is a test-only global.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement;
let root: Root;
beforeEach(() => { host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); });
describe("Fields", () => {
  it("keeps labels, required/optional copy and descriptions associated with unique controls", () => {
    act(() => root.render(<><Input label="Server name" required description="A name you recognize" placeholder="Build server" /><Textarea label="Notes" optional description="For your team" /></>));
    const fields = host.querySelectorAll("input, textarea");
    expect(new Set([...fields].map(field => field.id)).size).toBe(2);
    for (const field of fields) {
      expect([...host.querySelectorAll("label")].find(label => label.htmlFor === field.id)).toBeTruthy();
      expect(document.getElementById(field.getAttribute("aria-describedby") ?? "")?.textContent).toBeTruthy();
      expect(field.hasAttribute("aria-invalid")).toBe(false);
    }
    expect(host.textContent).toContain("Server name (required)"); expect(host.textContent).toContain("Notes (optional)");
  });
  it("adds errors without replacing a draft or dropping the caller's description", () => {
    const draw = (error?: string) => act(() => root.render(<><p id="scope">Current project</p><Input label="URL" defaultValue="http://draft" aria-describedby="scope" error={error} /><Textarea label="Notes" defaultValue="Retain this" error={error} /></>));
    draw(); draw("Cannot connect");
    expect(host.querySelector("input")?.value).toBe("http://draft"); expect(host.querySelector("textarea")?.value).toBe("Retain this");
    for (const field of host.querySelectorAll("input, textarea")) {
      expect(field.getAttribute("aria-invalid")).toBe("true");
      const ids = field.getAttribute("aria-describedby")!.split(" ");
      expect(ids.map(id => document.getElementById(id)?.textContent).join(" ")).toContain("Cannot connect");
    }
    expect(host.querySelector("input")?.getAttribute("aria-describedby")).toContain("scope");
    draw(); expect(host.querySelector("input")?.hasAttribute("aria-invalid")).toBe(false);
  });
});
