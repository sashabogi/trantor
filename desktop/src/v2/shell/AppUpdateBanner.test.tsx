// @vitest-environment happy-dom
// #14797: the update banner shows only for a strictly newer release, "Later" holds for that version
// (a newer one brings it back), and "Update now" runs the same app_update_install the Settings row uses.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mockIPC, clearMocks } from "@tauri-apps/api/mocks";
import type { InvokeArgs } from "@tauri-apps/api/core";
import type { AppUpdate } from "../../shared/api/client";
import { AppUpdateBanner, isNewerVersion, updatePending } from "./AppUpdateBanner";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const release = (over: Partial<AppUpdate> = {}): AppUpdate => ({
  current: "2.1.57", latest: "2.1.58", tag: "app-v2.1.58", assetName: "Trantor_2.1.58.dmg",
  url: "https://example.test/Trantor_2.1.58.dmg", size: 1, updateAvailable: true, ...over,
});

let host: HTMLDivElement;
let root: Root;
let invokes: Array<{ cmd: string; args?: InvokeArgs }>;
beforeEach(() => {
  sessionStorage.clear();
  host = document.createElement("div"); document.body.append(host); root = createRoot(host); invokes = [];
  mockIPC((cmd: string, args?: InvokeArgs) => {
    invokes.push({ cmd, args });
    // On success the real install relaunches and never answers; a pending promise models that.
    if (cmd === "app_update_install") return new Promise(() => {});
    return null;
  });
});
afterEach(() => { act(() => root.unmount()); host.remove(); clearMocks(); });

const render = (update: AppUpdate | null) => act(() => root.render(<AppUpdateBanner update={update} />));
const banner = () => host.querySelector("[data-app-update-banner]");
const button = (text: string) => [...host.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent === text) ?? null;

describe("AppUpdateBanner", () => {
  it("renders only when the latest release is newer than the installed one", () => {
    render(null);
    expect(banner()).toBeNull();
    render(release({ latest: "2.1.57", updateAvailable: false }));
    expect(banner()).toBeNull();
    // A flag that says available but an equal or older version stays quiet too.
    render(release({ latest: "2.1.57" }));
    expect(banner()).toBeNull();
    render(release({ latest: "2.1.56" }));
    expect(banner()).toBeNull();
    render(release());
    expect(banner()?.textContent).toContain("Trantor v2.1.58 is available. You have v2.1.57.");
    expect(banner()?.textContent).toContain("Installs to /Applications/Trantor.app and relaunches it.");
    expect(button("Update now")).not.toBeNull();
    expect(button("Later")).not.toBeNull();
  });

  it("keeps Later for that version, across a remount, until a newer version appears", () => {
    render(release());
    act(() => button("Later")!.click());
    expect(banner()).toBeNull();
    act(() => root.unmount());
    root = createRoot(host);
    render(release());
    expect(banner()).toBeNull();
    render(release({ latest: "2.1.59", tag: "app-v2.1.59" }));
    expect(banner()?.getAttribute("data-app-update-banner")).toBe("2.1.59");
  });

  it("Update now calls the existing install with the release's url and asset", async () => {
    render(release());
    await act(async () => { button("Update now")!.click(); });
    expect(invokes.filter(i => i.cmd === "app_update_install")).toEqual([
      { cmd: "app_update_install", args: { url: "https://example.test/Trantor_2.1.58.dmg", assetName: "Trantor_2.1.58.dmg" } },
    ]);
    expect(banner()?.textContent).toContain("the app will relaunch from /Applications/Trantor.app");
    expect(button("Installing…")?.disabled).toBe(true);
    expect(button("Later")?.disabled).toBe(true);
  });

  it("shows the install error and lets the operator try again", async () => {
    clearMocks();
    mockIPC((cmd: string) => { if (cmd === "app_update_install") throw new Error("download failed"); return null; });
    render(release());
    await act(async () => { button("Update now")!.click(); });
    expect(banner()?.textContent).toContain("The update did not install: download failed");
    expect(button("Update now")).not.toBeNull();
  });
});

describe("What's new before installing (#14809)", () => {
  it("opens the next release's GitHub notes from the banner", () => {
    render(release({ notes: "- Update checks every 30 minutes\n- Real Claude reset times" }));
    expect(document.querySelector("[data-whats-new]")).toBeNull();
    act(() => button("What's new")!.click());
    const sheet = document.querySelector("[data-whats-new]");
    expect(sheet?.getAttribute("aria-label")).toBe("What's new in Trantor 2.1.58");
    expect([...(sheet?.querySelectorAll("li") ?? [])].map(li => li.textContent)).toEqual(["Update checks every 30 minutes", "Real Claude reset times"]);
    expect(banner()?.textContent).not.toContain("Update checks");
  });

  it("has no What's new link when the release published no notes", () => {
    render(release({ notes: "" }));
    expect(button("What's new")).toBeNull();
    render(release());
    expect(button("What's new")).toBeNull();
  });
});

describe("version comparison", () => {
  it("compares major, minor and patch numerically", () => {
    expect(isNewerVersion("2.1.10", "2.1.9")).toBe(true);
    expect(isNewerVersion("v3.0.0", "2.9.99")).toBe(true);
    expect(isNewerVersion("2.1.9", "2.1.10")).toBe(false);
    expect(isNewerVersion("2.1.57", "2.1.57")).toBe(false);
    expect(updatePending(release({ updateAvailable: false }))).toBe(false);
  });
});
