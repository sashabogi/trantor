// @vitest-environment happy-dom
// A project wears its own art when its repo ships some (project_icon), the monogram otherwise.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emit } from "@tauri-apps/api/event";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { ProjectTile } from "./ProjectTile";

// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ART = "data:image/png;base64,iVBORw0KGgo=";
let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value), removeItem: (key: string) => values.delete(key) });
  // Each test uses its own project name: the icon cache is module-level by design.
  mockIPC((cmd, payload) => {
    if (cmd === "hub_request") return { status: 200, body: JSON.stringify({ logo: null }) };
    if (cmd !== "project_logo") return null;
    // SAFETY: project_icon is invoked with { project }.
    return (payload as { project: string }).project.startsWith("art-") ? { data: ART.split(",")[1], hash: "same", mode: "found", source: "app/icon.png" } : null;
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove(); clearMocks(); vi.unstubAllGlobals();
});
const show = async (node: React.ReactNode) => {
  await act(async () => { root.render(node); });
  await act(async () => { await new Promise(r => setTimeout(r, 10)); });
};

describe("ProjectTile art", () => {
  it("shows the repo's own icon when project_icon finds one, and keeps the corner dot", async () => {
    await show(<ProjectTile name="art-one" dot="needs-you" />);
    const tile = host.querySelector('[data-project-tile="art-one"]');
    expect(tile?.getAttribute("data-art")).toBe("repo");
    expect(tile?.querySelector("img")?.getAttribute("src")).toBe(ART);
    expect(tile?.textContent).toBe("");
    expect(JSON.parse(localStorage.getItem("trantor.project-logo.art-one") || "null")?.hash).toBe("same");
    expect(host.querySelector('[data-dot="needs-you"]')).not.toBeNull();
  });

  it("marks both visible projects with shared art away from the status dot", async () => {
    await show(<><ProjectTile name="art-pair-one" dot="needs-you" /><ProjectTile name="art-pair-two" /></>);
    const marks = [...host.querySelectorAll<HTMLElement>("[data-logo-mark]")];
    expect(marks).toHaveLength(2);
    expect(marks[0].textContent).not.toBe(marks[1].textContent);
    expect(marks[0].style.bottom).toBe("-2px");
    expect(marks[0].style.left).toBe("-2px");
    expect(host.querySelector<HTMLElement>("[data-dot]")?.style.top).toBe("-3px");
  });

  it("keeps the monogram when the repo has no art", async () => {
    await show(<ProjectTile name="plain-two" />);
    const tile = host.querySelector('[data-project-tile="plain-two"]');
    expect(tile?.getAttribute("data-art")).toBe("monogram");
    expect(tile?.textContent).toBe("PT");
  });

  it("falls back to the monogram when the image cannot be decoded", async () => {
    await show(<ProjectTile name="art-broken" />);
    const img = host.querySelector('[data-project-tile="art-broken"] img');
    expect(img).not.toBeNull();
    await act(async () => { img?.dispatchEvent(new Event("error")); });
    const tile = host.querySelector('[data-project-tile="art-broken"]');
    expect(tile?.getAttribute("data-art")).toBe("monogram");
    expect(tile?.textContent).toBe("AB");
  });
});

it("matches nearby picture fingerprints even when the PNG hashes differ", async () => {
  mockIPC((cmd, payload) => {
    if (cmd === "hub_request") return { status: 200, body: JSON.stringify({ logo: null }) };
    if (cmd !== "project_logo") return null;
    // SAFETY: project_logo receives a project string from the hook.
    const { project } = payload as { project: string };
    return { data: ART.split(",")[1], hash: project, mode: "found", source: "app/icon.png",
      fingerprint: Array.from({ length: 1024 }, (_, i) => (i % 4 === 3 ? 255 : project.endsWith("other") ? 10 : project.endsWith("one") ? 120 : 128)) };
  });
  await show(<><ProjectTile name="near-one" /><ProjectTile name="near-two" /><ProjectTile name="near-other" /></>);
  expect(host.querySelectorAll("[data-logo-mark]")).toHaveLength(2);
  expect(host.querySelector('[data-project-tile="near-other"] [data-logo-mark]')).toBeNull();
});

it("shows the hub picture while discovery is still running", async () => {
  let finish: (value: null) => void = () => {};
  const pending = new Promise<null>(resolve => { finish = resolve; });
  mockIPC(cmd => {
    if (cmd === "hub_request") return { status: 200, body: JSON.stringify({ logo: {
      data: ART.split(",")[1], hash: "remote", mode: "found", source: "app/icon.png",
    } }) };
    if (cmd === "project_logo") return pending;
    return null;
  });
  try {
    await show(<ProjectTile name="slow-search" />);
    expect(host.querySelector("img")?.getAttribute("src")).toBe(ART);
  } finally { await act(async () => { finish(null); await pending; }); }
});

it("shows a saved picture on the first render while the hub is unreachable", async () => {
  localStorage.setItem("trantor.project-logo.cached-start", JSON.stringify({
    data: ART.split(",")[1], hash: "saved", mode: "found", source: "app/icon.png",
  }));
  mockIPC(cmd => { if (cmd === "hub_request") throw new Error("offline"); return null; });
  await show(<ProjectTile name="cached-start" />);
  expect(host.querySelector("img")?.getAttribute("src")).toBe(ART);
});

it("two dark rounded tiles with different small marks stay distinct", async () => {
  // Samples of a dark rounded tile with small bright horizontal versus vertical marks.
  const sample = (vertical: boolean) => Array.from({ length: 1024 }, (_, i) => {
    const pixel = Math.floor(i / 4), x = pixel % 16, y = Math.floor(pixel / 16);
    if (i % 4 === 3) return (x < 2 || x > 13) && (y < 2 || y > 13) ? 0 : 255;
    const mark = vertical ? x === 8 && y >= 6 && y <= 9 : y === 8 && x >= 6 && x <= 9;
    return mark ? 230 : 30;
  });
  mockIPC((cmd, payload) => {
    if (cmd === "hub_request") return { status: 200, body: JSON.stringify({ logo: null }) };
    if (cmd !== "project_logo") return null;
    // SAFETY: project_logo receives the hook's project name.
    const { project } = payload as { project: string };
    return { data: ART.split(",")[1], hash: project, mode: "found", source: "app/icon.png", fingerprint: sample(project.endsWith("vertical")) };
  });
  await show(<><ProjectTile name="dark-horizontal" /><ProjectTile name="dark-vertical" /></>);
  expect(host.querySelectorAll("[data-logo-mark]")).toHaveLength(0);
});

it("an hour, remounts and hub events search each project once, one at a time", async () => {
  vi.useFakeTimers();
  const searches = new Map<string, number>();
  let active = 0, peak = 0;
  mockIPC(async (cmd, payload) => {
    if (cmd === "hub_request") return { status: 200, body: JSON.stringify({ logo: null }) };
    if (cmd !== "project_logo") return null;
    // SAFETY: project_logo receives the hook's project name.
    const { project } = payload as { project: string };
    searches.set(project, (searches.get(project) || 0) + 1);
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setTimeout(resolve, 2));
    active--;
    return null;
  }, { shouldMockEvents: true });
  const tiles = <>{Array.from({ length: 17 }, (_, i) => <ProjectTile key={i} name={`cost-${i}`} />)}</>;
  try {
    await act(async () => { root.render(tiles); });
    await act(async () => { await vi.advanceTimersByTimeAsync(3600000); });
    await act(async () => { root.render(null); });
    await act(async () => { root.render(tiles); });
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect([...searches.values()]).toEqual(Array(17).fill(1));
    expect(peak).toBe(1);
  } finally { vi.useRealTimers(); }
});

it("a hub change during queued discovery is read after that discovery finishes", async () => {
  let finish: (value: null) => void = () => {};
  const pending = new Promise<null>(resolve => { finish = resolve; });
  let remote = { data: ART.split(",")[1], hash: "before", mode: "found", source: "app/icon.png" };
  mockIPC(cmd => {
    if (cmd === "hub_request") return { status: 200, body: JSON.stringify({ logo: remote }) };
    if (cmd === "project_logo") return pending;
    return null;
  }, { shouldMockEvents: true });
  try {
    await show(<ProjectTile name="event-during-discovery" />);
    remote = { ...remote, data: "bmV3", hash: "after", mode: "chosen" };
    await act(async () => {
      await emit("hub-event", JSON.stringify({ type: "project-logo", project: "event-during-discovery" }));
      finish(null); await pending;
      await new Promise(resolve => setTimeout(resolve, 20));
    });
    expect(host.querySelector("img")?.getAttribute("src")).toBe("data:image/png;base64,bmV3");
  } finally { await act(async () => { finish(null); await pending; }); }
});

it("reconnect publishes a picture found while offline without searching again", async () => {
  let online = false, searches = 0, uploaded = false;
  const logo = { data: ART.split(",")[1], hash: "offline-found", mode: "found", source: "app/icon.png" };
  mockIPC((cmd, payload) => {
    if (cmd === "project_logo") { searches++; return logo; }
    if (cmd !== "hub_request") return null;
    if (!online) throw new Error("offline fixture");
    // SAFETY: hub_request carries the typed HTTP method from HubClient.
    if ((payload as { method: string }).method === "POST") uploaded = true;
    return { status: 200, body: JSON.stringify({ logo: uploaded ? logo : null }) };
  });
  await show(<ProjectTile name="offline-new-picture" />);
  online = true;
  await act(async () => {
    window.dispatchEvent(new Event("online"));
    await new Promise(resolve => setTimeout(resolve, 20));
  });
  expect(searches).toBe(1);
  expect(uploaded).toBe(true);
  expect(host.querySelector("img")?.getAttribute("src")).toBe(ART);
});
