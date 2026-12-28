// @vitest-environment happy-dom
// #13984 drill: the queue shows 12 rows then asks; old testing projects are rolled-up rows.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { DashboardScreen } from "./index";
import { useDashboardData } from "./useDashboardData";
import { HubClient, type Proposal, type FileHold } from "../../../shared/api/client";
import { InboxDetail } from "../Inbox/Detail";
import { makeInboxItems } from "../Inbox/model";
import { DutyDarkNote } from "./DutyDark";
import { RecentPanels } from "./RecentPanels";
import { NeedsYou } from "./NeedsYou";
import type { QueueItem } from "./model";
import type { Decisions } from "./useDecisions";
// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const noop = () => Promise.resolve();
const d: Decisions = { decided: new Set<string>(), busy: "", error: "", decideProposal: noop, decideHold: noop };
const items = (n: number): QueueItem[] =>
  Array.from({ length: n }, (_, i) => ({ key: `testing:${i}`, kind: "testing", project: "p", seat: "s", title: `row ${i}`, ts: i }));

let host: HTMLDivElement;
let root: Root;
beforeEach(() => { host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); clearMocks(); vi.restoreAllMocks(); });
const btn = (text: string) => [...host.querySelectorAll("button")].find(b => b.textContent?.includes(text));

describe("NeedsYou", () => {
  it("shares decision order and consequences with Inbox and submits an approval once", async () => {
    const proposal: Proposal = { id: 3, session: "kimi-9", project: "trantor", scope: "restart", condition: "dead", exclusions: "live", status: "pending", ts: 300 };
    const item: QueueItem = { key: "proposal:3", kind: "proposal", project: "trantor", seat: "kimi-9", title: "Restart?", ts: 300, proposal };
    let finish = () => {};
    const approve = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
    const open = vi.fn();
    act(() => root.render(<NeedsYou items={[item]} d={{ ...d, decideProposal: approve }} onNavigate={open} />));
    const actions = () => [...host.querySelectorAll('[data-decision-actions] button')];
    const hierarchy = () => actions().map(b => [b.textContent, b.getAttribute("data-variant")]);
    const homeOrder = hierarchy();
    const homeCopy = host.querySelector('[data-decision-actions] p')?.textContent;
    expect(homeOrder).toEqual([["Open", "quiet"], ["Deny", "secondary"], ["Approve", "primary"]]);
    act(() => btn("Open")?.click());
    expect(open).toHaveBeenCalledWith("inbox", "trantor");
    await act(async () => { const affirm = btn("Approve"); affirm?.click(); affirm?.click(); });
    expect(approve).toHaveBeenCalledTimes(1);
    expect(approve).toHaveBeenCalledWith(proposal, "approved");
    await act(async () => { finish(); });
    const inbox = makeInboxItems({ messages: [], proposals: [proposal], holds: [], peers: [], cards: [] })[0];
    act(() => root.render(<InboxDetail client={new HubClient("http://test")} item={inbox} cards={[]} peers={[]}
      onSettled={() => {}} onOpenConversation={() => {}} onOpenCard={() => {}} />));
    expect(hierarchy()).toEqual(homeOrder);
    expect(host.querySelector('[data-decision-actions] p')?.textContent).toBe(homeCopy);
  });

  it("keeps No-go secondary, Go trailing primary, and ordinary reviews secondary", async () => {
    const hold: FileHold = { id: 4, project: "trantor", file: "src/a.ts", session: "codex-8", other: "glm-5", status: "pending", ts: 200 };
    const decide = vi.fn(async () => {});
    const item: QueueItem = { key: "hold:4", kind: "hold", project: "trantor", seat: "codex-8", title: "Held edit", ts: 200, hold };
    act(() => root.render(<NeedsYou items={[item, ...items(1)]} d={{ ...d, decideHold: decide }} onNavigate={() => {}} />));
    expect([...host.querySelectorAll('[data-decision-actions] button')].map(b => b.textContent)).toEqual(["Open", "No-go", "Go"]);
    expect(btn("Review")?.getAttribute("data-variant")).toBe("secondary");
    expect(host.querySelectorAll('[data-variant="primary"]')).toHaveLength(1);
    await act(async () => { btn("No-go")?.click(); });
    expect(decide).toHaveBeenCalledWith(hold, "nogo");
  });

  it("shows a disconnected hub with a working Retry instead of a quiet empty state", async () => {
    const client = new HubClient("http://test");
    const health = vi.spyOn(client, "health").mockRejectedValue(new Error("Connection refused"));
    await act(async () => root.render(<DutyDarkNote client={client} />));
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Hub disconnected");
    expect(host.textContent).toContain("Connection refused");
    await act(async () => btn("Retry")?.click());
    expect(health).toHaveBeenCalledTimes(2);
  });

  it("distinguishes pending and failed recent panels from successful empty results", async () => {
    const client = new HubClient("http://test");
    vi.spyOn(client, "handoffs").mockResolvedValue([]);
    const learning = vi.spyOn(client, "learning").mockRejectedValue(new Error("Lessons offline"));
    act(() => root.render(<RecentPanels client={client} projects={["trantor"]} onNavigate={() => {}} />));
    expect(host.querySelector('[aria-label="Loading handoffs"]')).not.toBeNull();
    expect(host.textContent).not.toContain("No handoffs yet.");
    await act(async () => { await Promise.resolve(); });
    expect(host.textContent).toContain("No handoffs yet.");
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Lessons unavailable");
    expect(host.textContent).not.toContain("No lessons yet.");
    await act(async () => btn("Retry")?.click());
    expect(learning).toHaveBeenCalledTimes(2);
  });

  it("caps at 12 rows and expands on Show N more", () => {
    act(() => root.render(<NeedsYou items={items(20)} d={d} onNavigate={() => {}} />));
    expect(host.querySelectorAll("[data-kind='testing']").length).toBe(12);
    expect(host.querySelector("h2")?.textContent).toBe("Needs you 0");
    expect(host.querySelector("h3")?.textContent).toBe("Waiting for a drill 20");
    act(() => btn("Show 8 more")?.click());
    expect(host.querySelectorAll("[data-kind='testing']").length).toBe(20);
    expect(btn("Show")).toBeUndefined();
  });

  it("renders a project testing rollup with its oldest age and opens that Board", () => {
    const onNavigate = vi.fn();
    const rollup: QueueItem = { key: "testing:old:trantor", kind: "testing", project: "trantor", seat: "", title: "trantor: 41 cards in testing over a week", ts: Date.now() - 20 * 864e5, testingCount: 41 };
    act(() => root.render(<NeedsYou items={[rollup]} d={d} onNavigate={onNavigate} />));
    expect(host.querySelectorAll("[data-kind='testing']")).toHaveLength(1);
    expect(host.textContent).toContain("trantor: 41 cards in testing over a week");
    expect(host.textContent).toContain("20d");
    expect(host.querySelector("h2")?.textContent).toBe("Needs you 0");
    expect(host.querySelector("h3")?.textContent).toBe("Waiting for a drill 41");
    act(() => btn("Review")?.click());
    expect(onNavigate).toHaveBeenCalledWith("board", "trantor");
  });

  it("matches the actionable headline and counts drills separately", () => {
    const questions: QueueItem[] = [
      { key: "message:1", kind: "message", project: "p", seat: "kimi-9:p", title: "Question", ts: 1 },
      { key: "message:2", kind: "message", project: "p", seat: "glm-5:p", title: "Another question", ts: 2 },
    ];
    act(() => root.render(<NeedsYou items={[...questions, ...items(2)]} d={d} onNavigate={() => {}} />));
    expect(host.querySelector("h2")?.textContent).toBe("Needs you 2");
    expect(host.querySelector("h3")?.textContent).toBe("Waiting for a drill 2");
    expect(host.querySelectorAll("[data-kind='message']")).toHaveLength(2);
    expect(host.querySelectorAll("[data-kind='testing']")).toHaveLength(2);
  });
});

function DashboardProbe({ client }: { client: HubClient }) {
  const data = useDashboardData(client);
  return <><button onClick={() => void data.reload()}>Reload</button><output>{JSON.stringify({ known: data.known, knownLoaded: data.knownLoaded, loading: data.loading, error: data.error, proposals: data.proposals })}</output></>;
}

const dashboardClient = () => {
  const client = new HubClient("http://dashboard.test", async ({ path }) => ({ status: path === "/needs-you" ? 404 : 200, body: JSON.stringify({
    tasks: [], peers: [], proposals: [], holds: [], messages: [], cursor: 0, machines: [], entries: [], autonomy: {}, handoffs: [], lessons: { global: [], byAgent: {} },
  }) }));
  vi.spyOn(client, "streamEvents").mockReturnValue(() => {});
  return client;
};
function dashboardIPC(projects: () => string[] | Promise<string[]>) {
  mockIPC(command => {
    if (command === "known_projects") return projects();
    if (command === "identity_name") return "operator";
    if (command === "local_sessions" || command === "orch_restorables") return [];
    if (command === "dismissed_sessions_list") return "[]";
    if (command === "plugin:event|listen") return 1;
    return null;
  });
}

describe("Dashboard data failures", () => {
  it("keeps knownLoaded false after a failed first lookup and retries into a real empty state", async () => {
    const projects = vi.fn<() => Promise<string[]>>().mockRejectedValueOnce(new Error("Projects offline")).mockResolvedValue([]);
    dashboardIPC(projects);
    const client = dashboardClient();
    await act(async () => root.render(<DashboardProbe client={client} />));
    expect(host.querySelector("output")?.textContent).toContain('"knownLoaded":false');
    expect(host.querySelector("output")?.textContent).toContain('"loading":false');
    expect(host.textContent).toContain("Projects offline");
    await act(async () => btn("Reload")?.click());
    expect(projects).toHaveBeenCalledTimes(2);
    expect(host.querySelector("output")?.textContent).toContain('"knownLoaded":true');
    expect(host.querySelector("output")?.textContent).toContain('"error":""');
  });

  it("Home offers Retry for a failed project lookup instead of Start a project", async () => {
    const projects = vi.fn<() => Promise<string[]>>().mockRejectedValueOnce(new Error("Projects offline")).mockResolvedValue([]);
    dashboardIPC(projects);
    const start = vi.fn();
    await act(async () => root.render(<DashboardScreen client={dashboardClient()} project="" onNavigate={() => {}} onStartProject={start} />));
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Projects offline");
    expect(host.textContent).not.toContain("No projects yet");
    await act(async () => btn("Retry")?.click());
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.textContent).toContain("No projects yet");
  });

  it("keeps successful projects and decisions when a reload fails", async () => {
    const projects = vi.fn<() => Promise<string[]>>().mockResolvedValueOnce(["trantor"]).mockRejectedValueOnce(new Error("Projects offline")).mockResolvedValue(["trantor"]);
    dashboardIPC(projects);
    const client = dashboardClient();
    const proposal: Proposal = { id: 3, session: "kimi-9", project: "trantor", scope: "restart", condition: "dead", exclusions: "live", status: "pending", ts: 300 };
    const proposals = vi.spyOn(client, "proposals").mockResolvedValueOnce({ proposals: [proposal], pendingCount: 1 })
      .mockRejectedValueOnce(new Error("Proposals offline")).mockResolvedValue({ proposals: [], pendingCount: 0 });
    await act(async () => root.render(<DashboardProbe client={client} />));
    await act(async () => btn("Reload")?.click());
    expect(host.textContent).toContain('"known":["trantor"]');
    expect(host.textContent).toContain('"knownLoaded":true');
    expect(host.textContent).toContain('"scope":"restart"');
    expect(host.textContent).toContain("Projects offline");
    expect(host.textContent).toContain("Proposals offline");
    await act(async () => btn("Reload")?.click());
    expect(proposals).toHaveBeenCalledTimes(3);
    expect(host.textContent).toContain('"proposals":[]');
    expect(host.textContent).toContain('"error":""');
  });
});
