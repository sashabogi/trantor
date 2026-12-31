// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { HubClient, type HubEvent } from "../../../shared/api/client";
import { needsYouApi, type NeedsYouView, type TryRow } from "../../../shared/api/needsYou";
import { useShellDecisions } from "../../shell/decisions";
import { InboxScreen } from "./index";
import { TopBar } from "../../shell/TopBar";
import { Rail } from "../../shell/Rail";
import { BottomBar } from "../../shell/BottomBar";
import { useDecisionsFor } from "../../shell/decisionsAdapter";
import { jumpHits } from "../../../features/search/jump";
import { needsYouQueue } from "../Dashboard/needsYouQueue";
import { peekWorkspaceSeat } from "../../shell/seatIntent";

// SAFETY: React’s test-only flag is installed on the test global.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const trial = (id: number, project = "harbor"): TryRow => ({ id: `try:${project}:${id}`, kind: "try", project, from: "claude", ts: 100,
  title: `Try ${id}`, answer: { path: "/task/try-answer", body: { id, tryId: `trial-${id}`, project } },
  detail: { card: id, id: `trial-${id}`, what: `Try ${id}`, lookFor: "The right berth comes first", build: "Build 45, on your phone", at: 100, by: "claude" }, deferredUntil: null });
const initial = (): NeedsYouView => ({ needsYou: [
  { id: "ask:tidepool:8", kind: "ask", project: "tidepool", from: "claude:tidepool", title: "Leave the weeks open?", ts: 100,
    answer: { path: "/send", body: { to: "claude:tidepool", re: 8, project: "tidepool" } },
    detail: { id: 8, project: "tidepool", from: "claude:tidepool", to: "owner", kind: "ask", text: "Leave the weeks open?", ts: 100, options: ["Leave open"] } },
  { id: "question:harbor:s:q", kind: "question", project: "harbor", from: "mac", title: "Which berth?", ts: 101,
    answer: { path: "/session/answer", body: { project: "harbor", session: "s", toolId: "q" } }, detail: { kind: "ask", ask: [] } },
  { id: "terminal:lantern:s:p", kind: "terminal", project: "lantern", from: "mac", title: "Allow command?", ts: 102,
    answer: { path: "/session/answer", body: { project: "lantern", session: "s", toolId: "p" } }, detail: { id: "p", title: "Allow command?" } },
], toTry: [trial(1), trial(2), trial(3, "lantern")], counts: { needsYou: 3, toTry: 3 }, projects: [
  { project: "harbor", needsYou: 1, toTry: 2 }, { project: "tidepool", needsYou: 1, toTry: 0 }, { project: "lantern", needsYou: 1, toTry: 1 },
] });
let host: HTMLDivElement, root: Root, client: HubClient, view: NeedsYouView;
let emit: Set<(e: HubEvent) => void>, writes: { path: string; body: Record<string, string | number | boolean> }[];
let status: number, writeStatus: number;
beforeEach(() => {
  view = initial(); status = 200; writeStatus = 200; writes = []; emit = new Set();
  mockIPC((command, args) => {
    if (command === "identity_name") return "owner";
    if (command === "known_projects") return [];
    if (command === "machine_id") return "test-mac";
    if (command === "hub_request" && args && "path" in args && "body" in args) {
      const path = String(args.path);
      if (path === "/needs-you") return { status, body: JSON.stringify(status === 200 ? view : { error: "unavailable" }) };
      if (args.method === "GET" && path.split("?")[0] === "/project-logo") return { status: 200, body: JSON.stringify({ logo: null }) };
      const body = JSON.parse(String(args.body)); writes.push({ path, body });
      if (writeStatus !== 200) return { status: writeStatus, body: JSON.stringify({ error: "Please retry" }) };
      if (path === "/task/try-answer") view = { ...view, toTry: view.toTry.filter(r => r.answer.body.id !== body.id), counts: { ...view.counts, toTry: view.counts.toTry - 1 } };
      if (path === "/needs-you/defer") {
        const until = body.undo ? null : Date.now() + 86400000;
        view = { ...view, toTry: view.toTry.map(r => r.id === body.id ? { ...r, deferredUntil: until } : r), counts: { ...view.counts, toTry: view.counts.toTry + (body.undo ? 1 : -1) } };
        return { status: 200, body: JSON.stringify({ ok: true, deferredUntil: until }) };
      }
      return { status: 200, body: JSON.stringify({ ok: true }) };
    }
    return null;
  });
  client = new HubClient("http://needs-test");
  vi.spyOn(client, "inbox").mockResolvedValue({ messages: [], cursor: 0 });
  vi.spyOn(client, "peers").mockResolvedValue([]);
  vi.spyOn(client, "tasks").mockResolvedValue([]);
  vi.spyOn(client, "holds").mockResolvedValue({ holds: [] });
  vi.spyOn(client, "proposals").mockResolvedValue({ proposals: [], pendingCount: 0 });
  vi.spyOn(client, "intake").mockResolvedValue([]);
  vi.spyOn(client, "events").mockResolvedValue({ events: [] });
  vi.spyOn(client, "delivered").mockResolvedValue();
  vi.spyOn(client, "streamEvents").mockImplementation(cb => { emit.add(cb); return () => { emit.delete(cb); }; });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); clearMocks(); vi.restoreAllMocks(); });
const click = async (label: string) => { const b = [...host.querySelectorAll("button")].find(b => b.textContent === label); expect(b, label).toBeDefined(); await act(async () => b!.click()); };
const select = async (id: string) => { await act(async () => host.querySelector<HTMLButtonElement>(`[data-inbox-key="${id}"]`)!.click()); };
function Count() { const d = useShellDecisions(client); return <output>{d.needsYou}:{d.decisionsFor("harbor")}</output>; }
const render = async () => { await act(async () => root.render(<><Count /><InboxScreen client={client} project="" onNavigate={vi.fn()} /></>)); };

it("uses the hub list for blocking items and counts, with project-grouped tries below", async () => {
  await render();
  expect(host.querySelector("output")?.textContent).toBe("3:1");
  expect(host.querySelector("[data-page-header] p")?.textContent).toBe("3 need you");
  expect(host.querySelectorAll("[data-try-project]")).toHaveLength(2);
  expect(host.textContent).toContain("To try when you have time");
  expect(host.querySelector('[data-inbox-key="question:harbor:s:q"]')?.textContent).toContain("harbor");
  expect(client.holds).not.toHaveBeenCalled();
  expect(client.proposals).not.toHaveBeenCalled();
});
it("answers a try with its exact target, then opens the next try", async () => {
  await render(); await select("try:harbor:1");
  expect(host.textContent).toContain("What to look for"); expect(host.textContent).toContain("The right berth comes first");
  await click("It works");
  expect(writes).toContainEqual({ path: "/task/try-answer", body: { id: 1, tryId: "trial-1", project: "harbor", ok: true, text: "" } });
  expect(host.querySelector('[aria-label="Try detail"] h2')?.textContent).toBe("Try 2");
  expect(host.querySelector("output")?.textContent).toBe("3:1");
});
it("asks what is wrong before submitting Not right", async () => {
  await render(); await select("try:harbor:1"); await click("Not right");
  expect(writes).toHaveLength(0);
  const box = host.querySelector<HTMLTextAreaElement>('[aria-label="What is wrong?"]')!;
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "The berth is missing"); box.dispatchEvent(new Event("input", { bubbles: true })); });
  await click("Send feedback");
  expect(writes[0]).toEqual({ path: "/task/try-answer", body: { id: 1, tryId: "trial-1", project: "harbor", ok: false, text: "The berth is missing" } });
});
it("defers with the Mac time zone, keeps the row reachable, and undoes", async () => {
  await render(); await select("try:harbor:1"); await click("Not now");
  expect(writes[0]).toEqual({ path: "/needs-you/defer", body: { id: "try:harbor:1", timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, undo: false } });
  expect(host.textContent).toContain("Kept for later");
  expect(host.querySelector('[aria-label="Try detail"] h2')?.textContent).toBe("Try 2");
  await click("Undo");
  expect(writes[1].body).toMatchObject({ id: "try:harbor:1", undo: true });
  expect(host.textContent).not.toContain("Kept for later");
});
it("refreshes every count on needs-you.changed", async () => {
  await render(); view = { ...view, needsYou: [], counts: { needsYou: 0, toTry: 3 }, projects: [] };
  await act(async () => { for (const cb of emit) cb({ type: "needs-you.changed", ts: 1, project: "harbor" }); });
  expect(host.querySelector("output")?.textContent).toBe("0:0");
  expect(host.querySelector("[data-page-header] p")?.textContent).toBe("0 need you");
});
it("opens chat questions through the existing Workspace chat", async () => {
  const go = vi.fn(); await act(async () => root.render(<InboxScreen client={client} project="" onNavigate={go} />));
  await select("question:harbor:s:q"); await click("Open in Chat");
  expect(go).toHaveBeenCalledWith("workspace", "harbor");
  expect(peekWorkspaceSeat("harbor")).toBeTruthy();
});
it("falls back only for an older hub, without To try", async () => {
  status = 404; await render(); expect(client.inbox).toHaveBeenCalledWith("owner");
  expect(host.textContent).not.toContain("To try"); expect(host.textContent).toContain("Nothing waiting on you.");
});
it("survives an answer without the lists, and a kind it doesn't know", async () => {
  // Read from text, as from another hub version: the types can't describe either answer.
  view = JSON.parse("{}");
  expect(await needsYouApi(client).read()).toBeNull();
  const known = initial(), later = { ...known.needsYou[0], id: "later:1", kind: "later", title: "From a newer hub" };
  view = JSON.parse(JSON.stringify({ ...known, needsYou: [later, ...known.needsYou] }));
  await render();
  expect(host.textContent).toContain("Leave the weeks open?"); expect(host.textContent).not.toContain("From a newer hub");
});
it("does not disguise a failed needs-you read as legacy or empty", async () => {
  status = 503; await render(); expect(host.querySelector('[role="alert"]')).not.toBeNull();
  expect(client.inbox).not.toHaveBeenCalled(); expect(host.textContent).not.toContain("Nothing waiting on you.");
});
it("uses signed transport for the list", async () => { expect(await needsYouApi(client).read()).toEqual(view); });

it("keeps a failed try answer and its feedback ready to retry", async () => {
  await render(); await select("try:harbor:1"); writeStatus = 503; await click("It works");
  expect(host.querySelector('[aria-label="Try detail"] h2')?.textContent).toBe("Try 1");
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("Please retry");
  expect(host.querySelectorAll("[data-try-project]")).toHaveLength(2);
  writeStatus = 200; await click("It works");
  expect(host.querySelector('[aria-label="Try detail"] h2')?.textContent).toBe("Try 2");
});
it("opens the next try when the phone answers the selected one", async () => {
  await render(); await select("try:harbor:1");
  view = { ...view, toTry: view.toTry.slice(1), counts: { ...view.counts, toTry: 2 } };
  await act(async () => { for (const cb of emit) cb({ type: "needs-you.changed", ts: 2 }); });
  expect(host.querySelector('[aria-label="Try detail"] h2')?.textContent).toBe("Try 2");
});
it("keeps the last list and selection on a failed refresh", async () => {
  await render(); await select("try:harbor:2"); status = 503;
  await act(async () => { for (const cb of emit) cb({ type: "needs-you.changed", ts: 2 }); });
  expect(host.querySelector('[aria-label="Try detail"] h2')?.textContent).toBe("Try 2");
  expect(host.querySelector("output")?.textContent).toBe("3:1");
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("Showing last known data");
});
it("keeps Capture approval on the Mac", async () => {
  view = { ...view, needsYou: [{ id: "approval:harbor:42", kind: "approval", project: "harbor", from: "recorder", ts: 1, title: "A recorded ticket",
    answer: { path: "/capture/approve", body: { id: 42, project: "harbor" } }, detail: { id: 42, title: "A recorded ticket", text: "", who: "recorder", priority: "" } }],
    counts: { needsYou: 1, toTry: 3 }, projects: [{ project: "harbor", needsYou: 1, toTry: 2 }] };
  const approve = vi.spyOn(client, "approveCapture").mockImplementation(async () => {
    view = { ...view, needsYou: [], counts: { ...view.counts, needsYou: 0 }, projects: [] };
    return { project: "harbor", card: 42, already: true };
  });
  await render(); expect(host.querySelector("output")?.textContent).toBe("1:1");
  await click("Approve"); expect(approve).toHaveBeenCalledWith(42);
  expect(host.querySelector("output")?.textContent).toBe("0:0");
});
it("uses the configured HubClient transport, including a hub that is still being resolved", async () => {
  const transport = vi.fn().mockRejectedValue(new Error("Still finding this project's hub."));
  await expect(needsYouApi(new HubClient("", transport)).read()).rejects.toThrow("Still finding");
  expect(transport).toHaveBeenCalledWith({ base: "", method: "GET", path: "/needs-you", body: null });
});
it("shares one list across the header, rail, bell, bottom bar and search counts", async () => {
  vi.spyOn(client, "balances").mockResolvedValue({ ts: Date.now(), entries: [], lowCount: 0, stale: false });
  vi.spyOn(client, "machinesHealth").mockResolvedValue({ machines: [], staleAfterMs: 90000 });
  const read = vi.spyOn(client.needsYou, "read");
  function Badges() {
    const d = useShellDecisions(client), decisionsFor = useDecisionsFor(client);
    const hits = jumpHits({ query: "", projects: ["harbor", "tidepool", "lantern", "idle"], open: [], live: [],
      seats: [{ project: "idle", name: "blocked-seat", presence: "needs-you", words: "blocked" }], decisionsFor, needsYou: true });
    return <><TopBar project="harbor" projects={[]} onProject={vi.fn()} mode="orchestrator" onMode={vi.fn()} onSearch={vi.fn()}
      needsYou={d.needsYou} me="owner" onNavigate={vi.fn()} onStartProject={vi.fn()} />
      <Rail screen="inbox" project="harbor" live={[]} needsYou={d.needsYou} decisionsFor={d.decisionsFor} update={null} onNavigate={vi.fn()} />
      <BottomBar client={client} onOpenUsage={vi.fn()} /><output>{hits.map(h => h.project).sort().join(",")}</output></>;
  }
  await act(async () => root.render(<Badges />));
  expect(read).toHaveBeenCalledTimes(1);
  expect(host.querySelector('[aria-label="Notifications, 3 need you"]')).not.toBeNull();
  expect(host.querySelector('[aria-label="Inbox, 3 need you"]')).not.toBeNull();
  expect(host.querySelector("[data-bar-waiting]")?.textContent).toBe("3 waiting");
  expect(host.querySelector("output")?.textContent).toBe("harbor,lantern,tidepool");
  view = { ...view, needsYou: view.needsYou.slice(0, 1), counts: { needsYou: 1, toTry: 3 }, projects: [{ project: "tidepool", needsYou: 1, toTry: 0 }] };
  await act(async () => { for (const cb of emit) cb({ type: "needs-you.changed", ts: 3 }); });
  expect(host.querySelector('[aria-label="Notifications, 1 need you"]')).not.toBeNull();
  expect(host.querySelector("[data-bar-waiting]")?.textContent).toBe("1 waiting");
  expect(host.querySelector("output")?.textContent).toBe("tidepool");
  await act(async () => root.render(<div />)); expect(emit.size).toBe(0);
});

it("keeps a tries-only inbox reachable when refresh fails", async () => {
  view = { ...view, needsYou: [], counts: { needsYou: 0, toTry: 3 }, projects: [] };
  await render(); await select("try:harbor:2"); status = 503;
  await act(async () => { for (const cb of emit) cb({ type: "needs-you.changed", ts: 5 }); });
  expect(host.querySelector('[aria-label="Try detail"] h2')?.textContent).toBe("Try 2");
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("503");
});
it("names the terminal prompt's project and opens its existing Chat flow", async () => {
  const go = vi.fn(); await act(async () => root.render(<InboxScreen client={client} project="" onNavigate={go} />));
  const row = host.querySelector('[data-inbox-key="terminal:lantern:s:p"]');
  expect(row?.textContent).toContain("lantern"); expect(row?.textContent).toContain("Terminal prompt");
  await select("terminal:lantern:s:p"); await click("Open in Chat");
  expect(go).toHaveBeenCalledWith("workspace", "lantern"); expect(peekWorkspaceSeat("lantern")).toBe("__orchestrator__");
});

const pendingTickets = () => [10, 11].map(intake_id => ({ intake_id, session: { id: "capture", title: "Unfiled recording" },
  title: `Unfiled ticket ${intake_id}`, ts: 1, recorded_by: { name: "Pat" }, machine: "studio-mac" }));
const intakeRow = (): NeedsYouView["needsYou"][number] => ({ id: "intake::capture", kind: "intake", project: "", from: "Pat", ts: 1,
  title: "Pat recorded 2 tickets via studio-mac · No project attached", where: "mac",
  answer: { path: "/intake/file", body: { project: "", ids: [10, 11] } },
  detail: { session: { id: "capture", title: "Unfiled recording" }, count: 2, tickets: pendingTickets() } });
function withIntake() {
  view = { ...view, needsYou: [intakeRow()], counts: { needsYou: 1, toTry: 3 }, projects: [{ project: "", needsYou: 1, toTry: 0 }] };
}
it("counts an intake recording once across Inbox, shell and Dashboard, without a Tickets filter", async () => {
  withIntake(); vi.mocked(client.intake).mockResolvedValue(pendingTickets());
  await render();
  expect(host.querySelector("output")?.textContent).toBe("1:0");
  expect(host.querySelector("[data-page-header] p")?.textContent).toBe("1 needs you");
  expect(host.querySelectorAll('[data-inbox-key="intake-capture"]')).toHaveLength(1);
  expect(host.textContent).toContain("Pat recorded 2 tickets via studio-mac");
  expect(host.textContent).toContain("Unfiled ticket 10"); expect(host.textContent).toContain("Unfiled ticket 11");
  expect(host.textContent).not.toContain("Tickets to file");
  expect(client.intake).not.toHaveBeenCalled();
  expect(needsYouQueue(view, [])[0]).toMatchObject({ inboxKey: "intake-capture", project: "" });
});
it.each(["start", "file"])("files the authoritative intake recording through the existing %s flow", async mode => {
  withIntake();
  vi.mocked(client.tasks).mockResolvedValue([{ id: 99, project: "harbor", title: "Existing task", status: "todo" }]);
  const file = vi.spyOn(client, "fileIntake").mockImplementation(async (started, project, ids) => {
    view = { ...view, needsYou: [], counts: { ...view.counts, needsYou: 0 }, projects: [] };
    return { project, started, approval: "ask", errors: [], tickets: ids.map(intake_id => ({ intake_id, card: intake_id, needs_approval: true })) };
  });
  await render();
  await click(mode === "start" ? "Start new project" : "File into…");
  if (mode === "start") {
    const input = host.querySelector<HTMLInputElement>('[aria-label="Trantor Tickets"] input')!;
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "harbor"); input.dispatchEvent(new Event("input", { bubbles: true })); });
  } else {
    const select = host.querySelector<HTMLSelectElement>('[aria-label="Existing project"]')!;
    await act(async () => { select.value = "harbor"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  }
  await click(mode === "start" ? "Start" : "File");
  expect(file).toHaveBeenCalledWith(mode === "start", "harbor", [10, 11]);
  expect(host.querySelector("output")?.textContent).toBe("0:0");
  expect(host.querySelector('[data-inbox-key="intake-capture"]')).toBeNull();
});
it("updates intake shell badges on an empty-project needs-you event", async () => {
  withIntake();
  function Badges() {
    const d = useShellDecisions(client);
    return <><TopBar project="" projects={[]} onProject={vi.fn()} mode="orchestrator" onMode={vi.fn()} onSearch={vi.fn()}
      needsYou={d.needsYou} me="owner" onNavigate={vi.fn()} onStartProject={vi.fn()} />
      <Rail screen="inbox" project="" live={[]} needsYou={d.needsYou} decisionsFor={d.decisionsFor} update={null} onNavigate={vi.fn()} />
      <BottomBar client={client} onOpenUsage={vi.fn()} /></>;
  }
  await act(async () => root.render(<Badges />));
  expect(host.querySelector('[aria-label="Notifications, 1 need you"]')).not.toBeNull();
  expect(host.querySelector('[aria-label="Inbox, 1 need you"]')).not.toBeNull();
  expect(host.querySelector('[data-bar-waiting]')?.textContent).toBe("1 waiting");
  view = { ...view, needsYou: [], counts: { ...view.counts, needsYou: 0 }, projects: [] };
  await act(async () => { for (const cb of emit) cb({ type: "needs-you.changed", project: "", ts: 4 }); });
  expect(host.querySelector('[aria-label="Notifications, 1 need you"]')).toBeNull();
  expect(host.querySelector('[data-bar-waiting]')).toBeNull();
});
it("keeps unfiled recordings counted on a 404 hub without To try or Tickets filters", async () => {
  status = 404; vi.mocked(client.intake).mockResolvedValue(pendingTickets());
  await render();
  expect(host.querySelector("output")?.textContent).toBe("1:0");
  expect(host.querySelector('[data-inbox-key="intake-capture"]')).not.toBeNull();
  expect(host.textContent).not.toContain("To try"); expect(host.textContent).not.toContain("Tickets to file");
});
