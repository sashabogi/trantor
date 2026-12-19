// @vitest-environment happy-dom
// #14491: the 2.0 Overseer column shows the hub's open verification gates with their blast line and an
// escalation ledger; Coordinate and Hold each send a real bus message through POST /send.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockIPC, clearMocks } from "@tauri-apps/api/mocks";
import { HubClient } from "../../../shared/api/client";
import { AgentsScreen } from "./index";
import { stubMemoryStorage } from "../../ui/memoryStorage.testkit";
import { setAppearance } from "../../ui/appearance";
// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const now = Date.now();
const PEERS = { peers: [
  { session: "codex-8", project: "trantor", lastSeen: now - 5_000 },
  { session: "glm-5:trantor", project: "trantor", lastSeen: now - 5_000 },
  { session: "claude:trantor-duty", project: "trantor", lastSeen: now - 5_000 },
  { session: "kimi-9:other", project: "other", lastSeen: now - 5_000 },
] };
const OVERSEER = { engine: true, lastTickTs: now - 2_000, tickMs: 30_000, clearMs: 1, dutySession: "claude:trantor-duty",
  watching: { sessions: 3, projects: 2, claims: 0, links: 0 }, autonomy: { trantor: 2 }, links: [], warnings: [], standing: 0 };
const GATES = { gates: [
  { id: 9, project: "trantor", claim: "Old paused gate", status: "open", ts: now - 48 * 86_400_000, stale: { reason: "project paused" } },
  { id: 7, project: "trantor", claim: "#12345 verify the migration on a copy of prod", howToVerify: "run it against the snapshot", status: "open", by: "codex-8", ts: now - 10 * 60_000 },
  { id: 8, project: "other", claim: "gate in another project", status: "open", by: "kimi-9:other", ts: now - 60_000 },
] };
const CARD = { task: { id: 12345, project: "trantor", title: "migrate", status: "doing", log: [{ text: "blast: 14 files depend on the 3 changed" }] }, related: [] };
const WARNING = String.fromCodePoint(0x26a0, 0xfe0f);
const MESSAGES = { events: [
  { id: 2, ts: now - 1000, type: "message", by: "hub:duty", project: "trantor", text: `${WARNING} UNDELIVERED for 2m: #12345 codex-8:trantor -> glm-5:trantor — "gate ping"`, toSession: "claude:trantor-duty" },
  { id: 1, ts: now - 3600_000, type: "message", by: "hub:duty", project: "trantor", text: `${WARNING} UNDELIVERED for 62m: #12345 codex-8:trantor -> glm-5:trantor — "gate ping"`, toSession: "claude:trantor-duty" },
  { id: 3, ts: now - 500, type: "message", project: "trantor", text: "hello" },
] };
const EMPTY = { tasks: [], proposals: [], holds: [], entries: [], machines: [], events: [], ts: now, staleAfterMs: 90_000 };

let sent: { to: string; text: string; project?: string }[];
let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  sent = [];
  stubMemoryStorage();
  mockIPC((command, args) => {
    if (command === "hub_request") {
      // SAFETY: hub_request args are { base, method, path, body } by the HubClient transport contract.
      const a = args as { method: string; path: string; body?: string };
      const path = a.path.split("?")[0];
      if (a.method === "POST" && path === "/send") {
        // SAFETY: the Overseer's /send body is { to, text, project } (useOverseer sendVerdict).
        const b = JSON.parse(a.body ?? "{}") as { to: string; text: string; project?: string };
        sent.push({ to: b.to, text: b.text, project: b.project });
        return { status: 200, body: JSON.stringify({ ok: true, id: sent.length }) };
      }
      const answer = path === "/peers" ? PEERS
        : path === "/overseer/status" ? OVERSEER
        : path === "/verify-gates" ? GATES
        : path.startsWith("/card/") || path === "/card" ? CARD
        : path === "/events" ? (a.path.includes("type=message") ? MESSAGES : { events: [] })
        : EMPTY;
      return { status: 200, body: JSON.stringify(answer) };
    }
    if (command === "workspace_cli") return JSON.stringify({ agents: [], balances: [] });
    if (command === "plugin:event|listen") return 1;
    return null;
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => { root.unmount(); setAppearance({ density: "standard" }); }); host.remove(); clearMocks(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const settle = () => act(async () => { await new Promise(r => setTimeout(r, 50)); });
const mount = async () => {
  await act(async () => { root.render(<AgentsScreen client={new HubClient("http://hub.test")} project="trantor" onNavigate={vi.fn()} />); });
  await settle();
};
const gatePanel = () => host.querySelector('section[aria-label="Verification gates"]');
const textButton = (scope: ParentNode, text: string) => [...scope.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent === text);

describe("Overseer column: verification gates and the escalation ledger (#14491)", () => {
  it("keeps hub-classified stale gates out of the current queue without discarding them", async () => {
    await mount();
    const stale = gatePanel()?.querySelector("details");
    expect(stale?.textContent).toContain("Stale · 1");
    expect(stale?.textContent).toContain("Old paused gate · project paused");
    expect(stale?.querySelectorAll("button").length).toBe(0);
    expect(gatePanel()?.querySelectorAll('[data-testid="gate-row"]').length).toBe(1);
    expect(sent).toEqual([]);
  });
  it("lists this project's open gates with their blast line, and not another project's", async () => {
    await mount();
    const rows = gatePanel()?.querySelectorAll('[data-testid="gate-row"]') ?? [];
    expect(rows.length).toBe(1);
    expect(rows[0].textContent).toContain("verify the migration on a copy of prod");
    expect(rows[0].textContent).toContain("run it against the snapshot");
    expect(rows[0].querySelector('[data-testid="gate-blast"]')?.textContent).toContain("#12345 · blast: 14 files depend on the 3 changed");
    expect(gatePanel()?.textContent).not.toContain("another project");
  });

  it("Coordinate sends the verdict on the bus to the opener and the live project seats, never the duty seat", async () => {
    await mount();
    const panel = gatePanel();
    if (!panel) throw new Error("the Overseer column rendered no gate panel");
    await act(async () => { textButton(panel, "Coordinate")?.click(); });
    await settle();
    expect(sent.map(s => s.to).sort()).toEqual(["codex-8", "glm-5:trantor"]);
    for (const s of sent) {
      expect(s.project).toBe("trantor");
      expect(s.text).toContain("gate #7");
      expect(s.text).toContain("coordinate directly");
    }
    expect(host.textContent).toContain("Coordinate sent to 2 seats");
  });

  it("Hold sends a hold verdict to the same seats", async () => {
    await mount();
    const panel = gatePanel();
    if (!panel) throw new Error("the Overseer column rendered no gate panel");
    await act(async () => { textButton(panel, "Hold")?.click(); });
    await settle();
    expect(sent.map(s => s.to).sort()).toEqual(["codex-8", "glm-5:trantor"]);
    expect(sent[0].text).toContain("hold changes until the gate is independently resolved");
    expect(host.textContent).toContain("Hold sent to 2 seats");
  });

  it("rolls repeated alerts into one expandable episode without emoji or a paragraph wall", async () => {
    await mount();
    const ledger = host.querySelector('section[aria-label="Escalation ledger"]');
    const rows = ledger?.querySelectorAll("[data-escalation-episode]") ?? [];
    expect(rows).toHaveLength(1);
    expect(rows[0].textContent).toContain("codex-8");
    expect(rows[0].textContent).toContain("glm-5");
    expect(rows[0].textContent).toContain("gate ping");
    expect(rows[0].textContent).not.toContain(WARNING);
    expect(rows[0].querySelector("svg")).not.toBeNull();
    const toggle = rows[0].querySelector("button");
    expect(toggle?.getAttribute("aria-expanded")).toBe("false");
    await act(async () => { toggle?.click(); });
    expect(toggle?.getAttribute("aria-expanded")).toBe("true");
    expect(rows[0].textContent).toContain("#12345");
    expect(rows[0].textContent).not.toContain(WARNING);
    expect(ledger?.textContent).not.toContain("hello");
  });

  it("uses the Density setting to start episodes expanded in Comfortable mode", async () => {
    act(() => setAppearance({ density: "comfortable" }));
    await mount();
    const row = host.querySelector('[data-escalation-episode="message:12345"]');
    const toggle = row?.querySelector("button");
    expect(toggle?.getAttribute("aria-expanded")).toBe("true");
    expect(row?.textContent).toContain("#12345");
    await act(async () => { toggle?.click(); });
    expect(toggle?.getAttribute("aria-expanded")).toBe("false");
    expect(row?.textContent).not.toContain("#12345");
  });
});
