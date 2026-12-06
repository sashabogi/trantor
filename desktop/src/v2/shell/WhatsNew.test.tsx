// @vitest-environment happy-dom
// #14809: the "What's new" sheet opens once after the version changes, lists every version since the
// one last seen, never shows on a version it already showed, and Settings > About reopens it.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pendingNotes, WhatsNewButton, WhatsNewOnUpdate } from "./WhatsNew";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const MD = `# Changelog

## Trantor 2.1.63 (2026-12-06)

- The sheet you are reading
- Uses \`code\` spans

## CLI 0.18.166 (2026-12-05)

- CLI only

## Trantor 2.1.62 (2026-12-05)

- Update checks every 30 minutes
`;

// happy-dom here exposes no localStorage (the chat tests' pattern): a Map-backed stand-in.
const store = new Map<string, string>();
const storage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => { store.set(k, v); },
};

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  store.clear();
  vi.stubGlobal("localStorage", storage);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

const mount = async (el: React.ReactElement) => { await act(async () => { root.render(el); }); };
const dialog = () => document.querySelector<HTMLElement>("[data-whats-new]");
const version = (v: string) => () => Promise.resolve(v);

describe("pendingNotes", () => {
  it("is null when the running version was already seen", () => {
    expect(pendingNotes(MD, "2.1.63", "2.1.63")).toBeNull();
  });
  it("adds a heading per version when more than one was skipped", () => {
    const n = pendingNotes(MD, "2.1.63", "2.1.61");
    expect(n?.title).toBe("What's new in Trantor 2.1.63");
    expect(n?.md).toContain("## Trantor 2.1.63");
    expect(n?.md).toContain("## Trantor 2.1.62");
    expect(n?.md).not.toContain("CLI only");
  });
});

describe("WhatsNewOnUpdate", () => {
  it("opens once after an update and stays closed on the next launch", async () => {
    localStorage.setItem("tr.whatsNew.seen", "2.1.62");
    await mount(<WhatsNewOnUpdate changelog={MD} version={version("2.1.63")} />);
    const d = dialog();
    expect(d?.getAttribute("aria-label")).toBe("What's new in Trantor 2.1.63");
    expect(d?.textContent).toContain("The sheet you are reading");
    expect(d?.querySelector("code")?.textContent).toBe("code");
    expect(d?.textContent).not.toContain("Update checks every 30 minutes");
    const close = [...(d?.querySelectorAll("button") ?? [])].find(b => b.textContent === "Close");
    await act(async () => { close?.click(); });
    expect(dialog()).toBeNull();
    expect(localStorage.getItem("tr.whatsNew.seen")).toBe("2.1.63");
    await act(async () => { root.unmount(); });
    root = createRoot(host);
    await mount(<WhatsNewOnUpdate changelog={MD} version={version("2.1.63")} />);
    expect(dialog()).toBeNull();
  });

  it("shows the running version's notes when no version was recorded yet", async () => {
    await mount(<WhatsNewOnUpdate changelog={MD} version={version("2.1.62")} />);
    expect(dialog()?.textContent).toContain("Update checks every 30 minutes");
  });

  it("closes on Escape", async () => {
    await mount(<WhatsNewOnUpdate changelog={MD} version={version("2.1.63")} />);
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    expect(dialog()).toBeNull();
    expect(localStorage.getItem("tr.whatsNew.seen")).toBe("2.1.63");
  });

  it("stays closed and marks the version seen when it has no notes", async () => {
    await mount(<WhatsNewOnUpdate changelog={MD} version={version("2.1.64")} />);
    expect(dialog()).toBeNull();
    expect(localStorage.getItem("tr.whatsNew.seen")).toBe("2.1.64");
  });
});

describe("WhatsNewButton", () => {
  it("reopens this version's notes from Settings > About", async () => {
    localStorage.setItem("tr.whatsNew.seen", "2.1.63");
    await mount(<WhatsNewButton version="2.1.63" changelog={MD} />);
    expect(dialog()).toBeNull();
    await act(async () => { host.querySelector("button")?.click(); });
    expect(dialog()?.textContent).toContain("The sheet you are reading");
  });

  it("is disabled with a reason when the version has no notes", async () => {
    await mount(<WhatsNewButton version="2.1.99" changelog={MD} />);
    const b = host.querySelector("button");
    expect(b?.disabled).toBe(true);
    expect(b?.title).toBe("No notes for this version");
  });
});
