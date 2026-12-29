// @vitest-environment happy-dom
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { emit } from "@tauri-apps/api/event";
import { useBrowserPresentation } from "./browserPresentation";
import { usePreviewDock } from "./usePreviewDock";
import { useLayoutSizes } from "./layoutState";
import { BROWSER_REVEAL_EVENT, BROWSER_STATE_EVENT, EMPTY_BROWSER_STATE, type BrowserState } from "./browserModel";
import { saveBrowserMode } from "./browserMode";

// SAFETY: React's test-only flag enables act warnings for this fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let host: HTMLDivElement;
let current: ReturnType<typeof useTogether>;
let pending: Map<string, (state: BrowserState) => void>;
let defer = false;
const page = (project: string): BrowserState => ({ ...EMPTY_BROWSER_STATE, project, url: "https://example.com/", active_page: "one",
  pages: [{ id: "one", url: "https://example.com/", title: "Example", driver: null, loading: false }] });
function useTogether(project: string) {
  const presentation = useBrowserPresentation(project);
  const dock = usePreviewDock(project, [], presentation.open);
  const layout = useLayoutSizes(project, "orchestrator", "preview");
  useEffect(() => { if (!dock.present) presentation.change("closed"); }, [dock.present, presentation.change]);
  return { presentation, dock, layout };
}
function Harness({ project }: { project: string }) { current = useTogether(project); return null; }
const show = (project: string) => act(async () => root.render(<Harness project={project} />));
const reveal = (project: string) => act(async () => emit(BROWSER_REVEAL_EVENT, { project }));
const restart = async (project: string) => { await act(async () => root.unmount()); root = createRoot(host); await show(project); };
beforeEach(() => {
  const memory = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (k: string) => memory.get(k) ?? null, setItem: (k: string, v: string) => memory.set(k, v), removeItem: (k: string) => memory.delete(k) });
  pending = new Map(); defer = false;
  mockIPC(async (command, args) => {
    if (command !== "browser_state") return null;
    // SAFETY: browser_state receives the project supplied by the hook.
    const { project } = args as { project: string };
    return defer ? new Promise<BrowserState>(resolve => pending.set(project, resolve)) : page(project);
  }, { shouldMockEvents: true });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); clearMocks(); vi.unstubAllGlobals(); });

it("opens A without opening B, even when B has a page and the legacy global flag is true", async () => {
  localStorage.setItem("trantor.v2.workspace.previewOpen", "true");
  await show("alpha"); await reveal("alpha");
  expect(current.dock.open).toBe(true);
  await show("beta");
  expect(current.dock.open).toBe(false);
  expect(current.presentation.state).toBe("closed");
});
it("keeps each project's placement, open choice and width through A/B/A and a restart", async () => {
  await show("alpha"); await reveal("alpha");
  await act(async () => { current.presentation.change("wide"); current.layout.commit("chat", 720); });
  await show("beta"); await reveal("beta");
  await act(async () => { current.presentation.change("side"); current.layout.commit("chat", 430); });
  await show("alpha");
  expect(current.presentation.state).toBe("wide"); expect(current.layout.sizes.chat).toBe(720);
  await restart("beta");
  expect(current.presentation.state).toBe("side"); expect(current.layout.sizes.chat).toBe(430);
  await act(async () => { current.dock.setOpen(false); current.presentation.change("closed"); });
  await show("alpha"); await restart("beta");
  expect(current.dock.open).toBe(false); expect(current.presentation.state).toBe("closed");
});
it("records a background reveal only for its project", async () => {
  await show("alpha"); await reveal("beta");
  expect(current.presentation.state).toBe("closed");
  await show("beta"); expect(current.dock.open).toBe(true);
  expect(current.presentation.state).toBe("side");
  await show("alpha"); expect(current.presentation.state).toBe("closed");
});
it("first opens beside chat and honors the saved Sites choice", async () => {
  await show("alpha"); await reveal("alpha"); expect(current.presentation.state).toBe("side");
  saveBrowserMode("wide"); await show("beta"); await reveal("beta"); expect(current.presentation.state).toBe("wide");
});
it("temporary hiding does not save the browser as closed", async () => {
  await show("alpha"); await reveal("alpha");
  await act(async () => current.presentation.change("closed"));
  await restart("alpha"); expect(current.dock.open).toBe(true); expect(current.presentation.state).toBe("side");
});
it("ignores a late state answer after switching projects", async () => {
  await show("alpha"); await reveal("alpha");
  defer = true; await show("beta"); const beta = pending.get("beta");
  await show("alpha"); const alpha = pending.get("alpha");
  await act(async () => alpha?.(page("alpha")));
  expect(current.presentation.state).not.toBe("closed");
  await act(async () => beta?.(page("beta")));
  expect(current.presentation.state).not.toBe("closed");
  defer = false; await show("beta"); expect(current.presentation.state).toBe("closed");
});

it("closing A stays closed after opening B and restarting A", async () => {
  await show("alpha"); await reveal("alpha");
  await act(async () => { current.dock.setOpen(false); current.presentation.change("closed"); });
  await show("beta"); await reveal("beta");
  await show("alpha"); expect(current.presentation.state).toBe("closed");
  await restart("alpha"); expect(current.dock.open).toBe(false);
});
it("closing the last page saves the project as closed", async () => {
  await show("alpha"); await reveal("alpha");
  await act(async () => emit(BROWSER_STATE_EVENT, { ...EMPTY_BROWSER_STATE, project: "alpha" }));
  expect(current.dock.open).toBe(false);
  await restart("alpha"); expect(current.presentation.state).toBe("closed");
});
it("restores an open project when a state event beats its initial query", async () => {
  await show("alpha"); await reveal("alpha"); await show("beta");
  defer = true; await show("alpha");
  await act(async () => emit(BROWSER_STATE_EVENT, page("alpha")));
  await act(async () => pending.get("alpha")?.(page("alpha")));
  expect(current.dock.open).toBe(true); expect(current.presentation.state).toBe("side");
});
it("restores an explicitly opened empty browser", async () => {
  await show("alpha"); await reveal("alpha"); await show("beta");
  defer = true; await show("alpha");
  await act(async () => pending.get("alpha")?.({ ...EMPTY_BROWSER_STATE, project: "alpha" }));
  expect(current.dock.open).toBe(true); expect(current.presentation.state).toBe("side");
});
