// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import type { Card } from "../../shared/api/client";
import { HubClient } from "../../shared/api/client";
import { Rail } from "../shell/Rail";
import { PlansBar } from "../shell/BottomBar";
import { MachinesPopover } from "../shell/MachinesPopover";
import { InboxList } from "../screens/Inbox/InboxList";
import { makeInboxItems } from "../screens/Inbox/model";
import { CardFace } from "../screens/Board/CardFace";
import { Toolbar } from "../screens/Board/Toolbar";
import { NO_FILTERS } from "../screens/Board/model";
import { AgentCard } from "../screens/Agents/AgentCard";
import { SeatBar } from "../screens/Workspace/SeatBar";
import { SeatStrip } from "../screens/Workspace/SeatStrip";
import { seatViews, type SeatView } from "../screens/Workspace/seatModel";
import type { Crew } from "../screens/Workspace/useCrew";
import { LONG_NAME_FIXTURES as LONG } from "./longNames";

// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const session = `${LONG.seat}:${LONG.project}`;
const card: Card = { id: 16334, project: LONG.project, title: LONG.card, status: "doing", assignee: session, updated: Date.now() };
const crew: Crew = {
  available: [], notice: null, busy: false, dismiss: () => {},
  start: async () => {}, stop: async () => {}, stopHelper: async () => {}, swap: async () => {},
};
const target = {
  key: session, label: LONG.seat, agent: LONG.seat, brand: "kimi", session,
  online: true, status: "working", isOrchestrator: false,
};
const seat: SeatView = {
  key: session, session, agent: LONG.seat, label: LONG.seat, brand: "kimi", presence: "working", words: "working", isOrchestrator: false, target,
};

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  const storage = new Map<string, string>([["trantor.v2.rail.expanded", "true"]]);
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value); },
    removeItem: (key: string) => { storage.delete(key); },
    clear: () => storage.clear(), key: () => null, length: 0,
  });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  mockIPC(command => {
    if (command === "machine_id") return "studio-mac";
    if (command === "git_panel") return JSON.stringify({ branch: LONG.branch, ahead: LONG.counts.ahead });
    return null;
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  clearMocks();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const render = (node: React.ReactNode) => act(() => root.render(node));
const titled = (title: string) => [...host.querySelectorAll<HTMLElement>("[title]")].find(el => el.title === title && el.classList.contains("truncate"));
function expectEllipsis(title: string): HTMLElement {
  const el = titled(title);
  expect(el, `missing full-name tooltip: ${title}`).toBeDefined();
  expect(el!.className).toContain("truncate");
  expect(el!.className).toMatch(/min-w-0|max-w-\[/);
  return el!;
}

describe("long-name overflow fixtures", () => {
  it("keeps the expanded rail project readable and its count badge separate", () => {
    render(<Rail screen="workspace" project={LONG.project} projects={[LONG.project]} live={[LONG.project]} needsYou={LONG.counts.needsYou} update={null} onNavigate={() => {}} />);
    const name = expectEllipsis(LONG.project);
    expect(name.className).toContain("flex-1");
    expect(host.querySelector("nav")?.className).toContain("w-[200px]");
    const badge = host.querySelector<HTMLElement>("[data-badge]");
    expect(badge?.textContent).toBe("99+");
    expect(badge?.className).toContain("shrink-0");
    expect(badge?.parentElement?.className).toContain("gap-2.5");
  });

  it("truncates compact seat tabs and keeps their full session tooltip", () => {
    render(<SeatStrip compact project={LONG.project} seats={seatViews([target], [], [], [], "studio-mac")} selectedKey={session} onSelect={() => {}}
      layout="focus" onLayout={() => {}} crew={crew} cards={[card]} mayDo={null} needs={{}} />);
    const tab = host.querySelector<HTMLButtonElement>('[role="tablist"][aria-label="Seats"] [role="tab"]');
    expect(tab?.title).toBe(session);
    const label = tab?.querySelector<HTMLElement>("span.max-w-\\[160px\\]");
    expect(label?.className).toContain("truncate");
    expect(label?.textContent).toBe(LONG.seat);
  });

  it("bounds seat-bar card and branch names and keeps the ahead count separate", async () => {
    await act(async () => root.render(<SeatBar project={LONG.project} seat={seat} card={card} crew={crew} tab="terminal" onTab={() => {}}
      changed={LONG.counts.needsYou} onNavigate={() => {}} onMessage={() => {}} />));
    await act(async () => { await Promise.resolve(); });
    expect(expectEllipsis(LONG.card).className).toContain("max-w-[260px]");
    const branch = expectEllipsis(`worktree · ${LONG.branch}`);
    expect(branch.className).toContain("max-w-[220px]");
    const ahead = host.querySelector<HTMLElement>("[data-branch-ahead]");
    expect(ahead?.textContent).toBe(`↑${LONG.counts.ahead}`);
    expect(ahead?.className).toContain("shrink-0");
  });

  it("truncates Inbox seat and project names with full-name tooltips", () => {
    const items = makeInboxItems({
      messages: [{ id: 1, from: session, to: "owner", project: LONG.project, text: "Can this long row ship?", kind: "ask", ts: Date.now(), refs: [card.id] }],
      proposals: [], holds: [], peers: [], cards: [card],
    });
    render(<InboxList items={items} filter="needs" selected={null} search="" sort="ranked" peers={[]} cards={[card]}
      onSearch={() => {}} onSort={() => {}} onSelect={() => {}} onClearStale={() => {}} />);
    expect(expectEllipsis(LONG.seat).className).toContain("max-w-[45%]");
    expect(expectEllipsis(LONG.project).className).toContain("min-w-0");
  });

  it("truncates Board card titles and separates long filter counts from labels", () => {
    render(<>
      <Toolbar view="lanes" onView={() => {}} filters={NO_FILTERS} onFilters={() => {}} seats={[]}
        counts={{ needsYou: LONG.counts.needsYou, drillOwed: LONG.counts.drillOwed }} onNewCard={() => {}} />
      <div className="w-[240px]"><CardFace card={card} selected={false} onOpen={() => {}} /></div>
    </>);
    expect(expectEllipsis(LONG.card).className).toContain("flex-1");
    const needs = host.querySelector<HTMLButtonElement>('button[title^="Testing cards nobody"]');
    const count = needs?.querySelector<HTMLElement>("[data-count]");
    expect(count?.textContent).toBe(String(LONG.counts.needsYou));
    expect(count?.className).toContain("ml-1.5");
    expect(count?.className).toContain("shrink-0");
  });

  it("truncates Agents seat and current-card names with full-name tooltips", () => {
    render(<AgentCard client={new HubClient("http://hub.test")} view={{ peer: { session, project: LONG.project, lastSeen: Date.now(), model: "kimi-for-coding" }, presence: "working", vendor: "Kimi", project: LONG.project }}
      card={card} plan={null} level={2} onNavigate={() => {}} />);
    expect(expectEllipsis(LONG.seat).className).toContain("flex-1");
    expect(expectEllipsis(LONG.card).className).toContain("truncate");
  });

  it("bounds Machines popover and bottom-bar machine names and separates waiting counts", () => {
    const machines = { staleAfterMs: 90_000, machines: [{ machine: LONG.machine, cpuPct: 140, memUsed: 1, memTotal: 2, ts: Date.now() }] };
    render(<>
      <MachinesPopover report={machines} history={{}} peers={[]} machineList={[]} loadWarnPct={100} memWarnPct={85} onClose={() => {}} />
      <PlansBar report={null} failure={null} refreshError={null} machines={machines} spinning={false} onRefresh={() => {}} onOpenUsage={() => {}}
        waiting={Array.from({ length: LONG.counts.waiting }, () => ({ label: LONG.seat, project: LONG.project }))} />
    </>);
    expect(expectEllipsis(LONG.machine).className).toContain("flex-1");
    const barTitle = `${LONG.machine}, very busy, load 140 percent, memory 50 percent`;
    expect(expectEllipsis(barTitle).className).toContain("max-w-[140px]");
    const barSign = host.querySelector<HTMLElement>("[data-bar-machine]");
    expect(barSign?.getAttribute("title")).toBe(barTitle);
    expect(barSign?.getAttribute("aria-label")).toBe(barTitle);
    const metric = barSign?.querySelector<HTMLElement>("[data-bar-machine-metric]");
    expect(metric?.textContent).toBe("140%");
    expect(metric?.className).toContain("shrink-0");
    const waiting = host.querySelector<HTMLElement>("[data-bar-waiting]");
    expect(waiting?.querySelector("[data-count]")?.textContent).toBe(String(LONG.counts.waiting));
    expect(waiting?.className).toContain("gap-[6px]");
  });
});
