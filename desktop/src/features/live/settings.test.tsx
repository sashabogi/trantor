// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { mockIPC, clearMocks } from "@tauri-apps/api/mocks";
import { createLiveApi } from "./api";
import { RETRY_MS, useLivePreferences } from "./preferences";
import { LiveSettings } from "./LiveSettings";
// SAFETY: React's test flag enables act checks in this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => { clearMocks(); vi.restoreAllMocks(); });
it("reads hub settings, writes only changed hub fields and keeps opening on this Mac", async () => {
  const requests: { method: string; path: string; body: string | null }[] = [];
  let settings = { enabled: true, keepDays: 30, phone: true };
  const api = createLiveApi("http://hub.test", async args => {
    requests.push(args);
    if (args.method === "POST") settings = { ...settings, ...JSON.parse(args.body!) };
    return { status: 200, body: JSON.stringify(args.path === "/keys/usage" ? {} : settings) };
  });
  const configs: string[][] = [];
  mockIPC((cmd, args) => {
    if (cmd === "config_command") { // SAFETY: config_command takes a string argv array.
      configs.push((args as { args: string[] }).args); return JSON.stringify({ value: "self" }); }
  });
  let prefs!: ReturnType<typeof useLivePreferences>;
  function Harness() { prefs = useLivePreferences(undefined, api); return null; }
  const host = document.createElement("div"), root = createRoot(host);
  try {
    await act(async () => root.render(<Harness />));
    expect(prefs.supported).toBe(true); expect(prefs.canManage).toBe(true);
    await act(async () => prefs.save({ ...prefs.value, phone: false }));
    expect(requests.filter(r => r.method === "POST")).toEqual([expect.objectContaining({ path: "/live/settings", body: '{"phone":false}' })]);
    await act(async () => prefs.save({ ...prefs.value, autoOpen: false }));
    expect(configs.some(args => args.includes("set") && args.includes("live.open") && args.includes(JSON.stringify("sign")))).toBe(true);
    expect(configs.every(args => args.includes("live.open"))).toBe(true);
  } finally { await act(async () => root.unmount()); }
});
it("keeps hub settings read only for a reader but permits their local opening choice", async () => {
  const api = createLiveApi("http://hub.test", async args => ({ status: args.path === "/keys/usage" ? 403 : 200, body: JSON.stringify({ enabled: true, keepDays: 7, phone: false }) }));
  mockIPC(() => JSON.stringify({ value: "sign" }));
  const host = document.createElement("div"), root = createRoot(host);
  function Harness() { const prefs = useLivePreferences(undefined, api); return prefs.loaded ? <LiveSettings value={prefs.value} save={prefs.save} canManage={prefs.canManage} browse={() => {}} /> : null; }
  try {
    await act(async () => root.render(<Harness />));
    expect(host.textContent).toContain("Only the hub owner can change these settings.");
    expect(host.querySelector<HTMLButtonElement>('[aria-label="Live enabled"]')?.disabled).toBe(true);
    expect([...host.querySelectorAll("button")].find(b => b.textContent === "Open by itself")?.disabled).toBe(false);
    expect(await createLiveApi("http://old.test", async () => ({ status: 404, body: "" })).settings()).toBe(null);
  } finally { await act(async () => root.unmount()); }
});
it("shows Live although the CLI doesn't know the opening choice, and comes back after a lost answer", async () => {
  vi.useFakeTimers();
  let up = false;
  const api = createLiveApi("http://hub.test", async args => {
    if (args.path === "/keys/usage") throw new Error("no answer");
    if (!up) throw new Error("Hub unreachable");
    return { status: 200, body: JSON.stringify({ enabled: true, keepDays: 30, phone: true }) };
  });
  mockIPC(() => { throw new Error("unknown config key live.open"); });
  let prefs!: ReturnType<typeof useLivePreferences>;
  function Harness() { prefs = useLivePreferences(undefined, api); return null; }
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(<Harness />));
    expect(prefs.supported).toBe(false);
    up = true;
    await act(async () => { await vi.advanceTimersByTimeAsync(RETRY_MS); });
    expect(prefs.supported).toBe(true); expect(prefs.value.autoOpen).toBe(true); expect(prefs.canManage).toBe(false);
  } finally { await act(async () => root.unmount()); vi.useRealTimers(); }
});
it("hides the Finished things leave Live by themselves switch on an older hub without autoPutAway", async () => {
  const oldApi = createLiveApi("http://old-hub.test", async args => ({
    status: 200,
    body: JSON.stringify(args.path === "/keys/usage" ? {} : { enabled: true, keepDays: 30, phone: true }),
  }));
  const newApi = createLiveApi("http://new-hub.test", async args => ({
    status: 200,
    body: JSON.stringify(args.path === "/keys/usage" ? {} : { enabled: true, keepDays: 30, phone: true, autoPutAway: true }),
  }));
  mockIPC(() => JSON.stringify({ value: "self" }));
  const host = document.createElement("div"), root = createRoot(host);
  function Harness({ api }: { api: ReturnType<typeof createLiveApi> }) {
    const prefs = useLivePreferences(undefined, api);
    return prefs.loaded ? <LiveSettings value={prefs.value} save={prefs.save} canManage={prefs.canManage} showAutoPutAway={prefs.autoPutAwaySupported} browse={() => {}} /> : null;
  }
  try {
    await act(async () => root.render(<Harness api={oldApi} />));
    expect(host.querySelector('[aria-label="Finished things leave Live by themselves"]')).toBeNull();
    expect(host.textContent).not.toContain("Finished things leave Live by themselves");

    await act(async () => root.render(<Harness api={newApi} />));
    expect(host.querySelector('[aria-label="Finished things leave Live by themselves"]')).not.toBeNull();
  } finally { await act(async () => root.unmount()); }
});
