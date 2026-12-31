// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { emit } from "@tauri-apps/api/event";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { LogoSetting } from "./LogoPage";
import { ProjectTile } from "../../ui/ProjectTile";
import type { ProjectLogo } from "../../../shared/api/projectLogo";

// SAFETY: React uses this documented test flag to track act updates.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement, root: Root;
let stored: ProjectLogo | null, failWrite: boolean, failRead: boolean, uploads: number, discoveries: number;
let missingRead: boolean, missingWrite: boolean;
const found: ProjectLogo = { data: "Zm91bmQ=", hash: "found", mode: "found", source: "app/icon.png" };
const chosen: ProjectLogo = { data: "Y2hvc2Vu", hash: "chosen", mode: "chosen", source: "picture.png" };
beforeEach(() => {
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value), removeItem: (key: string) => values.delete(key) });
  missingRead = false; missingWrite = false;
  stored = found; failWrite = false; failRead = false; uploads = 0; discoveries = 0;
  mockIPC((command, args) => {
    if (command === "hub_for_project") return "http://hub.invalid";
    if (command === "project_logo") { discoveries++; return found; }
    if (command === "plugin:dialog|open") return "/pictures/picture.png";
    if (command === "project_logo_prepare") return chosen;
    if (command === "hub_request") {
      // SAFETY: hub_request always receives method and JSON body from HubClient.
      const request = args as { method: string; body: string };
      if ((request.method === "GET" && missingRead) || (request.method === "POST" && missingWrite)) return { status: 404, body: "not found" };
      if (request.method === "GET" && failRead) return { status: 503, body: "{}" };
      if (request.method === "POST") {
        uploads++;
        if (failWrite) return { status: 403, body: JSON.stringify({ error: "project owner or orchestrator required" }) };
        const input = JSON.parse(request.body);
        stored = input.mode === "automatic" ? null : input;
      }
      return { status: 200, body: JSON.stringify({ logo: stored }) };
    }
    return null;
  }, { shouldMockEvents: true });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); clearMocks(); vi.unstubAllGlobals(); });
async function show(project: string) {
  await act(async () => root.render(<><ProjectTile name={project} /><LogoSetting project={project} /></>));
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
}
async function click(text: string) {
  const button = [...host.querySelectorAll("button")].find(b => b.textContent === text)!;
  await act(async () => { button.click(); await new Promise(resolve => setTimeout(resolve, 20)); });
}

it("choosing and resetting refresh every mounted picture immediately", async () => {
  await show("orchard-setting");
  expect(uploads).toBe(0); // matching found hash is not uploaded again
  expect(host.textContent).toContain("Found automatically · app/icon.png");
  await click("Choose picture");
  expect(host.textContent).toContain("Chosen picture · picture.png");
  expect([...host.querySelectorAll("img")].every(img => img.src.endsWith(chosen.data))).toBe(true);
  await click("Back to automatic");
  expect(host.textContent).toContain("Found automatically · app/icon.png");
  expect([...host.querySelectorAll("img")].every(img => img.src.endsWith(found.data))).toBe(true);
});

it("a denied change keeps the previous logo and explains the error", async () => {
  await show("orchard-denied"); failWrite = true;
  await click("Choose picture");
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("project owner or orchestrator required");
  expect(host.textContent).toContain("Found automatically · app/icon.png");
});

it("a remote chosen picture wins over a local discovered picture", async () => {
  stored = chosen;
  await show("orchard-remote");
  expect(uploads).toBe(0);
  expect(host.textContent).toContain("Chosen picture · picture.png");
});


it("a hub outage keeps the already chosen picture", async () => {
  stored = chosen;
  await show("orchard-offline"); failRead = true;
  await act(async () => {
    await emit("hub-event", JSON.stringify({ type: "project-logo", project: "orchard-offline" }));
    await new Promise(resolve => setTimeout(resolve, 20));
  });
  expect(host.textContent).toContain("Chosen picture · picture.png");
  expect(uploads).toBe(0);
});

it("opening Logo settings and resetting explicitly search again, hub events do not", async () => {
  await show("orchard-explicit-search");
  expect(discoveries).toBe(1);
  await act(async () => root.render(null));
  await show("orchard-explicit-search");
  expect(discoveries).toBe(2);
  await click("Back to automatic");
  expect(discoveries).toBe(3);
  await act(async () => {
    await emit("hub-event", JSON.stringify({ type: "project-logo", project: "orchard-explicit-search" }));
    window.dispatchEvent(new Event("focus")); window.dispatchEvent(new Event("online"));
    await new Promise(resolve => setTimeout(resolve, 20));
  });
  expect(discoveries).toBe(3);
});

it("a matching local source claims an imported picture only once", async () => {
  stored = { ...found, unclaimed: true };
  await show("orchard-imported");
  expect(uploads).toBe(1);
  expect(stored?.unclaimed).toBeUndefined();
  await act(async () => {
    await emit("hub-event", JSON.stringify({ type: "project-logo", project: "orchard-imported" }));
    await new Promise(resolve => setTimeout(resolve, 20));
  });
  expect(uploads).toBe(1);
});

const updateMessage = "Update the hub before changing this project's logo.";
function expectOldHub() {
  expect(host.textContent?.split(updateMessage)).toHaveLength(2);
  expect(host.textContent).not.toContain("/project-logo");
  expect(host.textContent).not.toMatch(/[–—]/);
  for (const label of ["Choose picture", "Back to automatic"]) {
    const button = [...host.querySelectorAll("button")].find(button => button.textContent === label)!;
    expect(button.disabled).toBe(true);
    expect(document.getElementById(button.getAttribute("aria-describedby")!)?.textContent).toContain(updateMessage);
  }
  expect(host.textContent).toContain("Found automatically · app/icon.png");
  expect(host.querySelectorAll("img").length).toBeGreaterThan(0);
  expect([...host.querySelectorAll("img")].every(img => img.src.endsWith(found.data))).toBe(true);
}
it("an older hub disables logo changes while the Mac's found picture stays visible", async () => {
  missingRead = true; missingWrite = true;
  await show("orchard-old-hub");
  expectOldHub();
  expect(uploads).toBe(0);
  missingRead = false; missingWrite = false;
  await act(async () => {
    window.dispatchEvent(new Event("online"));
    await new Promise(resolve => setTimeout(resolve, 20));
  });
  expect(host.textContent).not.toContain(updateMessage);
  expect([...host.querySelectorAll("button")].every(button => !button.disabled)).toBe(true);
});
it.each(["Choose picture", "Back to automatic"])("%s explains an unavailable logo endpoint and disables both changes", async label => {
  await show(`orchard-old-write-${label}`);
  missingWrite = true;
  await click(label);
  expectOldHub();
});
