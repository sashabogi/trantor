import { mockIPC, clearMocks } from "@tauri-apps/api/mocks";
// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LiveFiles } from "./files";
import { duration, makerOf, parseItems, type LiveItem } from "./model";
import { useLiveWorkspace } from "./useLiveWorkspace";
import { createLiveApi } from "./api";
import { HubClient, type HubEvent } from "../../shared/api/client";

// SAFETY: React's test flag enables act checks in this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
export const item = (id = "one", project = "alpha"): LiveItem => ({ id, project, title: "A clay model", by: "seat-1", machine: "worker", place: "on this Mac", kind: "model", state: "running", step: "Shaping", stepNumber: 1, stepTotal: 3, progress: .2, startedAt: Date.now(), updatedAt: Date.now(), endedAt: null, costText: "In your plan", leftText: "", note: "", problem: null, offers: [], savedIn: "", url: "", log: [], entries: [], rev: 1 });
let root: Root, host: HTMLDivElement;
let current: ReturnType<typeof useLiveWorkspace>;
let rows: LiveItem[], events: Set<(event: HubEvent) => void>;
let calls: string[], client: HubClient;
const api = createLiveApi("http://hub.test", async args => {
  calls.push(args.path);
  return { status: 200, body: JSON.stringify(args.path === "/live/settings" ? { enabled: true, keepDays: 30, phone: true } : { items: rows, serverTime: Date.now() }) };
});
function Harness({ project, blocked = false }: { project: string; blocked?: boolean }) {
  current = useLiveWorkspace(client, project, blocked, api);
  return <><input aria-label="Message" /><span>{current.items.length}</span></>;
}
const show = (project = "alpha", blocked = false) => act(async () => root.render(<Harness project={project} blocked={blocked} />));
async function update(row: LiveItem) {
  rows = [row];
  await act(async () => events.forEach(fn => fn(JSON.parse(JSON.stringify({ type: "live.updated", project: row.project, id: row.id, state: row.state, rev: row.rev })))));
}
beforeEach(() => {
  mockIPC(() => JSON.stringify({ value: true }));
  localStorage.clear(); rows = []; calls = []; events = new Set();
  client = new HubClient("http://hub.test");
  vi.spyOn(client, "streamEvents").mockImplementation(fn => { events.add(fn); return () => { events.delete(fn); }; });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); clearMocks(); vi.restoreAllMocks(); });
it("opens once beside chat without moving focus, closed stays closed, done stays", async () => {
  await show(); const input = host.querySelector("input")!; input.focus();
  await update(item()); expect(current.area.open).toBe(true); expect(current.area.placement).toBe("side");
  expect(document.activeElement).toBe(input);
  await act(async () => current.close());
  await update({ ...item(), rev: 2 }); expect(current.area.open).toBe(false);
  await update(item("two")); expect(current.area.open).toBe(true);
  await update({ ...item("two"), state: "done", rev: 2 }); expect(current.area.open).toBe(true);
});
it("never opens over a document or review and does not defer the interruption", async () => {
  await show("alpha", true); await update(item()); expect(current.area.open).toBe(false);
  await show(); expect(current.area.open).toBe(false);
});
it("ignores background projects and restores A, B, A and restart", async () => {
  await show(); await update(item("other", "beta")); expect(current.area.open).toBe(false);
  await update(item()); await act(async () => current.change({ placement: "wide", width: 700 }));
  await show("beta"); expect(current.area.open).toBe(false);
  await act(async () => current.change({ open: true, view: "browser", width: 420 }));
  await show(); expect(current.area).toMatchObject({ open: true, view: "live", placement: "wide", width: 700 });
  await act(async () => root.unmount()); root = createRoot(host); await show("beta");
  expect(current.area).toMatchObject({ open: true, view: "browser", width: 420 });
});
it("leaves unknown kinds and entries out", () => {
  const valid = item();
  expect(parseItems(JSON.parse(JSON.stringify([valid, { ...valid, id: "future", kind: "future" }])))).toHaveLength(1);
  expect(parseItems(JSON.parse(JSON.stringify([{ ...valid, entries: [{ id: "x", type: "future" }] }])))[0].entries).toEqual([]);
});
it("old hubs expose no Live controls", async () => {
  const old = createLiveApi("http://old.test", async () => ({ status: 404, body: "Not found" }));
  expect(await old.list("alpha")).toBe(null);
});
it("reads files in signed bounded chunks, deduplicates and frees blob URLs", async () => {
  const bytes = new Uint8Array(2 * 1024 * 1024 + 3).fill(42);
  const entry = { id: "file", type: "image" as const, title: "Picture", at: 0, name: "a.png", mime: "image/png", size: bytes.length, sha256: "abc", poster: null };
  const offsets: number[] = [];
  const reader = vi.fn(async (_p: string, _i: string, _e: string, offset: number, length: number) => {
    offsets.push(offset); let binary = ""; for (const b of bytes.slice(offset, offset + length)) binary += String.fromCharCode(b);
    return { data: btoa(binary), offset, size: bytes.length, sha256: "abc" };
  });
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:test"); const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const files = new LiveFiles(reader); expect(reader).not.toHaveBeenCalled();
  const [a, b] = await Promise.all([files.get("alpha", "one", entry), files.get("alpha", "one", entry)]);
  expect(a).toBe(b); expect(offsets).toEqual([0, 2 * 1024 * 1024]); files.dispose(); expect(revoke).toHaveBeenCalledWith("blob:test");
});
it("stops an in-flight download after disposal", async () => {
  let finish!: (value: { data: string; offset: number; size: number; sha256: string }) => void;
  const read = vi.fn(() => new Promise<{ data: string; offset: number; size: number; sha256: string }>(r => { finish = r; }));
  const files = new LiveFiles(read);
  const pending = files.get("alpha", "one", { id: "x", type: "image", name: "x.png", title: "x", at: 0, mime: "image/png", size: 3, sha256: "abc", poster: null });
  const check = expect(pending).rejects.toThrow(); files.dispose(); finish({ data: "YWJj", offset: 0, size: 3, sha256: "abc" }); await check;
  expect(read).toHaveBeenCalledTimes(1);
});
it("names the maker as people do, and doesn't call a new item zero minutes old", () => {
  expect(["codex-2:alpha", "studio:alpha", "claude:alpha", "seat-1"].map(makerOf)).toEqual(["codex-2", "orchestrator", "claude", "seat-1"]);
  expect(duration({ ...item(), startedAt: 0, updatedAt: 20_000, endedAt: null })).toBe("under a minute");
  expect(duration({ ...item(), startedAt: 0, updatedAt: 60_000, endedAt: null })).toBe("1 minute");
});
