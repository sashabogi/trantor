// @vitest-environment happy-dom
// #19230: rented machines from GET /rentals in the bar, the pop-up, the workspace block and Settings.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { HubClient, type HubEvent } from "../../shared/api/client";
import type { ProjectRent, Rental, RentPlace } from "../../shared/api/rentals";
import { SAMPLE_RENTED_MACHINE } from "../../features/fleet/machinesViewModel";
import { useRentedMachines } from "../../features/fleet/rentedMachines";
import { MachinesPage } from "../screens/Settings/MachinesPage";
import { RentPlaces } from "../screens/Settings/RentPlaces";
import { RentedMachines } from "../screens/Settings/RentedMachines";
import { FilesColumn } from "../screens/Workspace/FilesColumn";
import { WorkspaceMachinesBlock } from "../screens/Workspace/WorkspaceMachinesBlock";
import { stubMemoryStorage } from "../ui/memoryStorage.testkit";
import { RentedFace } from "../ui/RentedMachineItem";
import { BottomBar, PlansBar } from "./BottomBar";
import { takeSettingsSection } from "./settingsIntent";
import { requestMachinesPopover } from "./machinesPlacement";

// SAFETY: React reads this optional test-environment flag on the global object.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const MIN = 60_000, HOUR = 60 * MIN, START = new Date(2026, 11, 31, 23, 0).getTime();
// The hub's clock is an hour ahead: nothing may depend on the two agreeing.
const HUB = START + HOUR;
const noop = () => {};

const rental = (over: Partial<Rental> = {}): Rental => ({ id: "r1", project: "alpha", card: 7, title: "Hair for the figure", by: "claude-1:alpha", provider: "RunPod",
  gpu: "RTX 5090", priceHour: 3, startedAt: HUB - 10 * MIN, deadline: HUB + 45 * MIN, latestEnd: HUB + 48 * MIN, endedAt: null, why: "", confirmed: false,
  running: true, cost: 0.5, silentMs: 0, lastSign: HUB, ...over });
const project = (rentals: Rental[], over: Partial<ProjectRent> = {}): ProjectRent => ({ project: "alpha", limit: { day: 5, hour: 3 }, spentDay: 1, spentMonth: 12, rentals, ...over });

let host: HTMLDivElement, root: Root;
let projects: ProjectRent[], canLimit: string[], status: number, places: RentPlace[];
let calls: string[];
const streams = new Set<(event: HubEvent) => void>();
const emit = (event: Pick<HubEvent, "type" | "project">) => { for (const send of streams) send({ ts: 0, ...event }); };
class FakeHub extends HubClient {
  constructor() {
    super("http://hub.test", async ({ method, path, body }) => {
      calls.push(`${method} ${path}${body ? ` ${body}` : ""}`);
      if (path === "/rentals" && method === "GET") return { status, body: JSON.stringify(status === 200 ? { projects, canLimit } : { error: "not found" }) };
      if (path === "/rentals/providers") return { status, body: JSON.stringify(status === 200 ? { providers: places } : { error: "not found" }) };
      if (path.startsWith("/rentals/")) return { status, body: JSON.stringify(status === 200 ? {} : { error: "no" }) };
      return { status: 200, body: JSON.stringify({ machines: [], peers: [] }) };
    });
  }
  override streamEvents(onEvent: (event: HubEvent) => void) { streams.add(onEvent); return () => { streams.delete(onEvent); }; }
}
let hub: FakeHub;
const reads = () => calls.filter(call => call === "GET /rentals").length;

function Screen() {
  const rented = useRentedMachines(hub);
  return <>
    <PlansBar report={null} failure={null} refreshError={null} machines={null} spinning={false} onRefresh={noop} onOpenUsage={noop}
      rentedMachines={rented.shown} justEnded={rented.justEnded} onStopRented={rented.stop} onCheckedRented={rented.checked} />
    <WorkspaceMachinesBlock report={null} rented={rented.shown} panelHeightPx={900} onMinimize={noop} onOpenDetails={requestMachinesPopover} />
    <RentedMachines client={hub} />
  </>;
}
const settle = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const show = async () => { await act(async () => root.render(<Screen />)); await settle(); };
const event = async () => { await act(async () => emit({ type: "rent.changed", project: "alpha" })); await settle(); };
const bar = () => host.querySelector("[data-bar-rented]");
const block = () => host.querySelector("[data-workspace-machines]");
const page = () => host.querySelector("[data-rented-section]");
const popover = () => host.querySelector('[data-popover="machines"]');
const button = (name: string, inside: ParentNode = host) => [...inside.querySelectorAll("button")].find(b => b.textContent === name || b.getAttribute("aria-label") === name)!;
const click = async (target: Element) => { await act(async () => target.dispatchEvent(new MouseEvent("click", { bubbles: true }))); await settle(); };

beforeEach(() => {
  vi.useFakeTimers({ now: START });
  stubMemoryStorage();
  mockIPC(() => null);
  projects = [project([rental()])]; canLimit = []; places = []; status = 200; calls = []; streams.clear();
  hub = new FakeHub();
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); clearMocks(); vi.useRealTimers(); });

it("shows a rented machine in the bar, the block and the settings from one reading of the hub", async () => {
  await show();
  expect(reads()).toBe(1);
  expect(bar()!.textContent).toBe("Rented RTX 5090alpha10 min$0.50");
  expect(block()!.textContent).toContain("Rented RTX 5090alpha10 min$0.50 so farToday $1.00 of $5");
  expect(page()!.textContent).toContain("Today $1.00 of $5");
});
it("the app's own bar, left panel and Machines page read them by themselves", async () => {
  mockIPC(command => {
    if (command === "machine_cli") return JSON.stringify({ ok: true, machines: [], local: "studio-mac" });
    if (command === "git_worktrees" || command === "project_files") return "[]";
    return null;
  });
  const frame = { placement: "open" as const, width: 293, min: 200, max: 420, onLive: noop, onCommit: noop, onReset: noop, onExpand: noop };
  const onNavigate = vi.fn();
  places = PLACES;
  const app = (panel: boolean) => act(async () => root.render(<>
    {panel && <FilesColumn frame={frame} project="alpha" scope={null} scopeName="main" seats={[]} onPickScope={noop} onOpenFile={noop} onOpenChange={noop} onOpenCommit={noop} onNavigate={onNavigate} client={hub} />}
    <BottomBar client={hub} onOpenUsage={noop} />
    <MachinesPage client={{ capacity: async () => ({ ts: START, budgets: { providers: [] }, machines: [] }) }} hub={hub} project="alpha" projects={["alpha"]} />
  </>));
  await app(true); await settle();
  expect(reads()).toBe(1);
  expect(block()!.textContent).toContain("Rented RTX 5090"); expect(bar()).toBeNull();
  await click(block()!.querySelector("[data-rented-machine]")!);
  expect(button("Switch off now", popover()!)).toBeTruthy();
  expect(page()!.textContent).toContain("$12.00 in 30 days");
  expect(host.querySelector("[data-rent-places]")!.textContent).toContain("Higgsfield");
  await click(line());
  expect(onNavigate).toHaveBeenCalledWith("settings");
  expect(takeSettingsSection()).toBe("machines");
  await app(false); await settle();
  expect(bar()!.textContent).toContain("$0.50");
});
it("counts minutes and dollars on when the hub is silent, takes its next answer as the truth, and never counts past the latest end", async () => {
  await show();
  status = 500;
  await settle(4 * MIN);
  expect(bar()!.textContent).toBe("Rented RTX 5090alpha14 min$0.70");
  expect(page()!.textContent).toContain("$1.20 of $5 today$12.20 in 30 days");
  expect(page()!.textContent).toContain("counted on from its last answer");
  status = 200; projects = [project([rental({ cost: 0.65, lastSign: HUB + 3 * MIN })], { spentDay: 1.15 })];
  await event();
  expect(bar()!.textContent).toBe("Rented RTX 5090alpha13 min$0.65");
  status = 500;
  await settle(3 * HOUR);
  expect(bar()!.textContent).toBe("Rented RTX 5090alpha58 min$2.90");
});
it("asks at every beat of the machine readings and at rent.changed, with one timer for both", async () => {
  await show();
  expect(vi.getTimerCount()).toBeLessThanOrEqual(2); // the machine readings and the peers
  const before = reads();
  await settle(10_000);
  expect(reads()).toBe(before + 1);
  projects = [project([])];
  await event();
  expect(bar()).toBeNull(); expect(block()).toBeNull();
  expect(page()!.textContent).toContain("Nothing is rented right now.");
});
it("shows nothing and no error on a hub that does not know rented machines, and rarely asks it again", async () => {
  status = 404;
  await show();
  await settle(4 * MIN);
  expect([bar(), block(), page()]).toEqual([null, null, null]);
  expect(host.textContent).not.toMatch(/rent|404/i);
  expect(reads()).toBe(1);
  status = 200;
  await settle(2 * MIN);
  expect(bar()).not.toBeNull();
});
it("a click in the block or the bar opens what it works on, the price and the latest end", async () => {
  await show();
  await click(block()!.querySelector("[data-rented-machine]")!);
  const details = () => popover()!.querySelector("[data-rented-details]")!.textContent;
  expect(details()).toContain("Works on#7 Hair for the figure");
  expect(details()).toContain("Rented byclaude-1");
  expect(details()).toContain("Price$3.00 an hour at RunPod");
  expect(details()).toMatch(/Goes off by itselfat the latest .*12:48 AM/);
  await click(bar()!);
  expect(popover()).toBeNull();
  await click(bar()!);
  expect(details()).toContain("Hair");
});
it("asks once, says who switches it off, and says off only when the hub has the proof", async () => {
  await show();
  await click(bar()!);
  await click(button("Switch off now", popover()!));
  expect(popover()!.querySelector('[role="alertdialog"]')!.textContent).toMatch(/results that are not back yet are lost.*claude-1 rented it and switches it off, usually within a minute/);
  expect(calls.some(call => call.includes("/rentals/stop"))).toBe(false);
  projects = [project([rental({ stopAsked: { by: "pat", at: HUB } })])];
  await click(button("Switch it off", popover()!));
  expect(calls).toContain('POST /rentals/stop {"project":"alpha","id":"r1"}');
  expect(popover()!.textContent).toContain("Asked to switch off.");
  expect(popover()!.textContent).toContain("It costs until it is gone.");
  expect(host.textContent).not.toMatch(/is off|is gone at/);
  projects = [project([rental({ stopAsked: { by: "pat", at: HUB }, lastSign: HUB + 4 * MIN })])];
  await event();
  expect(popover()!.textContent).toContain("Still running 4 min after the request.");
  projects = [project([rental({ stopAsked: { by: "pat", at: HUB }, running: false, endedAt: START, confirmed: true, cost: 0.75 })])];
  await event();
  expect(bar()).toBeNull();
  expect(popover()!.textContent).toMatch(/Rented RTX 5090 for alpha is off since 11:00 PM\. It is gone at RunPod\. It cost \$0\.75\./);
  projects = [project([rental({ stopAsked: { by: "pat", at: HUB }, running: false, endedAt: START, confirmed: false })])];
  await event();
  expect(popover()!.textContent).toContain("Nobody saw this machine go");
  expect(popover()!.textContent).not.toContain("is off since");
});
it("names the other ways when the renting computer is silent, and says so when the request fails", async () => {
  projects = [project([rental({ silentMs: 4 * MIN, lastSign: HUB - 4 * MIN })])];
  await show();
  await click(bar()!);
  await click(button("Switch off now", popover()!));
  expect(popover()!.textContent).toContain("claude-1 has said nothing for 4 min.");
  expect(popover()!.textContent).toMatch(/does not answer\. Another computer with the key switches it off within a few minutes\. Without one it goes off by itself/);
  status = 500;
  await click(button("Switch it off", popover()!));
  expect(popover()!.querySelector('[role="alert"]')!.textContent).toContain("still running");
});
it("lists what each project spent, and lets only an owner set a limit", async () => {
  projects = [project([]), project([], { project: "beta", limit: null, spentDay: 0, spentMonth: 0 })];
  await show();
  const rows = () => [...page()!.querySelectorAll("[data-rented-project]")].map(row => row.textContent);
  expect(rows()[0]).toContain("alpha$1.00 of $5 today$12.00 in 30 days");
  expect(rows()[1]).toContain("No limit set, so nothing is rented.");
  expect(page()!.textContent).toContain("One started by hand at a service is not listed here and not counted.");
  expect(host.textContent).not.toMatch(/Change limit|Set a limit/);
  canLimit = ["alpha", "gamma"];
  await event();
  expect(page()!.querySelectorAll('[aria-label^="Change the limit"]').length).toBe(1);
  expect(button("Set a limit for a project")).toBeTruthy();
  await click(button("Change the limit of alpha"));
  const type = (value: string) => act(async () => {
    const field = page()!.querySelector("input")!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const save = async () => { await act(async () => page()!.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }))); await settle(); };
  await type("five"); await save();
  expect(page()!.textContent).toContain("Enter dollars from 0 to 1000");
  expect(calls.some(call => call.includes("/rentals/limit"))).toBe(false);
  await type("7.50"); await save();
  expect(calls).toContain('POST /rentals/limit {"project":"alpha","day":7.5}');
  expect(page()!.querySelector("form")).toBeNull();
});
it("keeps room for the longest number, so nothing moves while they grow", async () => {
  const block = (spentUsd: number, todayUsd: number) => act(async () => root.render(<WorkspaceMachinesBlock report={null} rented={[{ ...SAMPLE_RENTED_MACHINE, spentUsd, todayUsd, limitUsd: 20 }]}
    panelHeightPx={900} onMinimize={noop} onOpenDetails={noop} />));
  const room = () => [...host.querySelectorAll<HTMLElement>("span")].find(span => span.style.minWidth)!.style.minWidth;
  await block(1, 9.99); const before = room();
  await block(1, 10); expect(room()).toBe(before);
  // As wide as its words, or as the card without the bar: never cut while there is room.
  expect([...host.querySelectorAll("span")].find(span => span.textContent === "Today $10.00 of $20" && !span.children.length)!.className).toContain("w-max max-w-[calc(100%-24px)]");
});

const lost = (over: Partial<Rental> = {}) => rental({ running: false, endedAt: HUB, confirmed: false, why: "no sign of life any more", site: "runpod.io", ...over });
it("a machine nobody saw go stays everywhere, says what to do, and goes only when a person says that they checked", async () => {
  await show();
  await click(bar()!);
  projects = [project([lost()], { now: HUB })];
  await event();
  await settle(3 * HOUR);
  expect(bar()!.textContent).toBe("Rented RTX 5090alphaMay still cost$0.50");
  expect(block()!.textContent).toContain("May still cost$0.50Today");
  expect(block()!.querySelector("[data-machines-summary]")!.textContent).toBe("1 rented");
  for (const where of [popover()!, page()!]) {
    expect(where.textContent).toContain("Nobody saw this machine go, so it may still cost money.");
    expect(where.textContent).toContain("trantor rent stop r1 --project alpha");
    expect(button("Switch off now", where)).toBeUndefined();
  }
  expect(page()!.textContent).not.toContain("Nothing is rented right now.");
  const opened: unknown[] = [];
  mockIPC((command, args) => { if (command === "plugin:opener|open_url") opened.push(args); return null; });
  await click(button("Open RunPod", popover()!));
  expect(opened).toEqual([expect.objectContaining({ url: "https://runpod.io" })]);
  status = 500;
  await click(button("I checked, it's off", popover()!));
  const question = () => popover()!.querySelector('[role="alertdialog"]');
  expect(question()!.textContent).toContain("Did you look at RunPod, and it's off there? This switches nothing off.");
  await click(button("Not yet", popover()!));
  expect(question()).toBeNull();
  expect(calls.some(call => call.includes("/rentals/checked"))).toBe(false);
  await click(button("I checked, it's off", popover()!));
  await click(button("Yes, it's off there", popover()!));
  expect(popover()!.querySelector('[role="alert"]')).toBeTruthy(); expect(bar()).not.toBeNull();
  status = 200;
  projects = [project([lost({ checked: { by: "pat", at: HUB + 3 * HOUR } })], { now: HUB + 3 * HOUR })];
  await click(button("Yes, it's off there", popover()!));
  expect(calls).toContain('POST /rentals/checked {"project":"alpha","id":"r1","off":true}');
  expect(bar()).toBeNull(); expect(block()).toBeNull();
  expect(page()!.textContent).toMatch(/pat checked at .* that it is off\. That is written down/);
  expect(button("It still runs", popover()!)).toBeTruthy();
  projects[0].now = HUB + 26 * HOUR;
  await event();
  expect(popover()!.textContent).not.toContain("pat checked");
  expect(page()!.textContent).toContain("pat checked");
  projects = [project([lost({ looks: [{ by: "pat", at: HUB + 3 * HOUR, off: true }, { by: "sam", at: HUB + 26 * HOUR, off: false }] })], { now: HUB + 26 * HOUR })];
  await click(button("It still runs", page()!));
  expect(calls).toContain('POST /rentals/checked {"project":"alpha","id":"r1","off":false}');
  expect(bar()!.textContent).toContain("May still cost");
  expect(page()!.textContent).toMatch(/sam said at .* that it still runs/);
  projects = [project([lost({ checked: { by: "pat", at: HUB } })], { now: HUB + 25 * HOUR })];
  await event();
  expect(page()!.textContent).not.toContain("pat checked");
});
it("a credits machine whose time is over stays too, with the words for a machine Trantor cannot switch off", async () => {
  projects = [project([lost({ provider: "Higgsfield", site: "higgsfield.ai", unit: "credits", bySession: true, cost: 71, why: "its time is over, and nobody said that it is off" })], { now: HUB })];
  await show();
  expect(bar()!.textContent).toContain("May still cost71 credits");
  // Whole in the narrow block: the amount alone, and neither text may break into a second line.
  const words = [...block()!.querySelectorAll<HTMLElement>("[data-rented-machine] span")].filter(span => !span.children.length);
  const cost = words.find(span => span.textContent === "71 credits")!, still = words.find(span => span.textContent === "May still cost")!;
  for (const word of [cost, still]) expect(word.className).toMatch(/whitespace-nowrap|truncate/);
  expect(page()!.textContent).toMatch(/The time it was allowed ended at .*, and claude-1 did not say that it is off/);
  expect(page()!.textContent).not.toContain("trantor rent stop");
  expect(button("Open Higgsfield", page()!)).toBeTruthy();
});
it("a machine that the money limit ended says so for an hour, everywhere, and is not counted as running", async () => {
  projects = [project([rental({ running: false, endedAt: HUB, confirmed: true, why: "the money limit of the day is reached", cost: 1.1 })], { now: HUB })];
  await show();
  expect(bar()!.textContent).toContain("Off, money limit$1.10");
  expect(block()!.querySelector("[data-machines-summary]")!.textContent).toBe("0");
  expect(page()!.textContent).toMatch(/Switched off at .*: the money limit of the day is reached\. It is gone at RunPod/);
  projects = [project([rental({ running: false, endedAt: HUB, confirmed: true, why: "the money limit of the day is reached" })], { now: HUB + 61 * MIN })];
  await event();
  expect(bar()).toBeNull();
});
it("a request that goes unheard names the whole command, with the project", async () => {
  projects = [project([rental({ stopAsked: { by: "pat", at: HUB - 5 * MIN } })])];
  await show();
  expect(page()!.textContent).toContain('run "trantor rent stop r1 --project alpha" on a computer with the key');
});
it("keeps the machine's name beside a long project name, and cuts the project", () => {
  const project = "ferry-timetable-for-the-northern-harbor";
  const box = document.createElement("div");
  box.innerHTML = renderToStaticMarkup(<RentedFace rented={{ ...SAMPLE_RENTED_MACHINE, project }} />);
  const name = [...box.querySelectorAll("span")].find(span => span.textContent === `Rented ${SAMPLE_RENTED_MACHINE.type}` && !span.children.length);
  const cut = box.querySelector(`[title="${project}"]`);
  expect(name?.classList.contains("shrink-0")).toBe(true);
  expect(cut?.classList.contains("min-w-0")).toBe(true);
  expect(cut?.classList.contains("shrink-0")).toBe(false);
});

it("two accounts of one computer count once in the block, under the name a person gave it", async () => {
  mockIPC(command => {
    if (command === "machine_cli") return JSON.stringify({ ok: true, local: "", machines: [{ label: "linuxbox", name: "Linux box", ssh: "pat@10.0.0.9" }, { label: "linuxbox-renders", name: "Renders", ssh: "agents@10.0.0.9" }] });
    return command === "git_worktrees" || command === "project_files" ? "[]" : null;
  });
  projects = [];
  const load = (machine: string) => ({ machine, cpuPct: 10, memUsed: 1, memTotal: 4, ts: Date.now() });
  const frame = { placement: "open" as const, width: 293, min: 200, max: 420, onLive: noop, onCommit: noop, onReset: noop, onExpand: noop };
  await act(async () => root.render(<FilesColumn frame={frame} project="alpha" scope={null} scopeName="main" seats={[]} onPickScope={noop} onOpenFile={noop} onOpenChange={noop} onOpenCommit={noop} client={hub}
    machines={{ staleAfterMs: 90_000, machines: [load("linuxbox"), load("linuxbox-renders")] }} />));
  await settle();
  expect(block()!.querySelector("[data-machines-summary]")!.textContent).toBe("1");
  expect(block()!.textContent).toContain("Linux box");
  expect(block()!.querySelector("[data-workspace-machines-list]")!.className).toContain("overflow-x-hidden");
});

const place = (id: string, over: Partial<RentPlace> = {}): RentPlace => ({ id, name: id, short: id, kind: "machine", unit: "dollars", start: true, how: "", site: `${id}.example`, state: "ready",
  accounts: [{ name: "", amount: 48.2 }], amount: 48.2, ageMs: 4 * MIN, by: "studio-mac", byHand: false, error: "", cheapest: { gpu: "RTX 5090", hour: 1.39 }, prices: [{ gpu: "RTX 5090", hour: 1.39 }], ...over });
const nobody = { accounts: [], amount: null, ageMs: null, by: "", state: "no account" as const, cheapest: null, prices: [] };
const PLACES = [place("runpod", { name: "RunPod", short: "RunPod" }),
  place("vast", { name: "Vast.ai", short: "Vast", accounts: [{ name: "primary", amount: 2.52 }, { name: "secondary", amount: 18.7 }], amount: 21.22, prices: [{ gpu: "RTX 5090", hour: 0.5 }, { gpu: "H100", hour: 2 }], cheapest: { gpu: "RTX 5090", hour: 0.5 } }),
  place("higgsfield", { name: "Higgsfield", short: "Higgsfield", unit: "credits", start: false, amount: 1005.9, cheapest: { gpu: "L40S", hour: 71 } }),
  place("colab", { name: "Google Colab", short: "Colab", unit: "units", start: false, ...nobody }), place("cerebras", { name: "Cerebras", kind: "models", start: false, ...nobody })];
const row = (id: string) => host.querySelector(`[data-rent-place="${id}"]`)!;
const line = () => host.querySelector("[data-rent-places-line]")!;
const Places = ({ onOpen = noop }: { onOpen?: () => void }) => {
  const rented = useRentedMachines(hub);
  return <><WorkspaceMachinesBlock report={null} rented={[SAMPLE_RENTED_MACHINE]} places={rented.places} onOpenPlaces={onOpen} panelHeightPx={900} onMinimize={noop} onOpenDetails={noop} /><RentPlaces client={hub} /></>;
};
const showPlaces = async (onOpen?: () => void) => { await act(async () => root.render(<Places onOpen={onOpen} />)); await settle(); };

it("lists every service with balance, price and age while nothing is rented, and one line in the block opens the page (#19232)", async () => {
  projects = []; places = PLACES;
  const onOpen = vi.fn();
  await showPlaces(onOpen);
  expect(line().textContent).toBe("Can rent: RunPod $48, Vast $21, Higgsfield 1,006 credits");
  expect(row("runpod").textContent).toContain("RunPodReady$48.20 read 4 min agoFrom $1.39 an hour (RTX 5090)");
  expect(row("vast").textContent).toContain("primary $2.52, secondary $18.70");
  expect(row("higgsfield").textContent).toContain("1,006 credits read 4 min agoFrom 71 credits an hour (L40S)");
  expect(row("colab").textContent).toContain("No account connected");
  expect(row("cerebras").textContent).toBe("CerebrasFor models, not a machine.No account connected");
  await click(button("Prices at Vast.ai"));
  expect(row("vast").querySelector("ul")!.textContent).toBe("RTX 5090$0.50H100$2.00");
  await click(line());
  expect(onOpen).toHaveBeenCalledOnce();
});
it("a balance too small for an hour turns yellow, an old one shows its age, a number by hand its date, and the age goes on by itself", async () => {
  places = [place("runpod", { name: "RunPod", short: "RunPod", state: "needs money", amount: 0.4 }), place("vast", { name: "Vast.ai", short: "Vast", ageMs: 59 * MIN, error: "the balance could not be read: away" }),
    place("colab", { name: "Google Colab", short: "Colab", unit: "units", amount: 80, ageMs: 3 * 24 * HOUR, byHand: true, cheapest: null, prices: [] })];
  await showPlaces();
  expect(line().querySelector<HTMLElement>("[data-poor]")!.style.color).toBe("var(--v2-warn)");
  expect(line().textContent).toBe("Can rent: RunPod $0.40, too little, Vast $48, Colab 80 units (3 days old)");
  expect(row("runpod").textContent).toContain("Needs money");
  expect(row("runpod").textContent).toContain("Add money at runpod.example.");
  expect(row("vast").textContent).toContain("Last try: the balance could not be read: away");
  expect(row("colab").textContent).toContain("entered by hand on Dec 28, 2026");
  status = 500;
  await settle(3 * MIN);
  expect(line().textContent).toContain("Vast $48 (1 h old)");
  expect(row("vast").textContent).toContain("$48.20 1 h old");
});
it("is not green on a balance that is old or could not be read again", async () => {
  places = [place("runpod", { name: "RunPod", ageMs: 5 * HOUR, fresh: false, error: "the balance could not be read: away" }), place("vast", { name: "Vast.ai", fresh: false, error: "the balance could not be read: away" }), place("other", { fresh: true })];
  await showPlaces();
  const state = (id: string) => row(id).querySelector<HTMLElement>(".flex-1")!;
  expect([state("runpod"), state("vast"), state("other")].map(word => [word.textContent, word.style.color])).toEqual([["Balance is old", "var(--v2-warn)"], ["Balance could not be read again", "var(--v2-warn)"], ["Ready", "var(--v2-ok)"]]);
  status = 500;
  await settle(HOUR);
  expect(state("other").textContent).toBe("Balance is old");
});
it("says that the hub is too old instead of hiding the part", async () => {
  status = 404;
  await showPlaces();
  expect(host.querySelector("[data-rent-places]")!.textContent).toContain("has to be updated");
  expect(line()).toBeNull();
});
it("a machine paid in credits is never shown in dollars, and Trantor offers no switch for it", async () => {
  projects = [project([rental({ provider: "Higgsfield", gpu: "L40S", unit: "credits", bySession: true, priceHour: 71, cost: 11.8 })], { limit: { day: 5, hour: 3, credits: 100 }, credits: { day: 20, month: 40 } })];
  projects[0].now = HUB; projects[0].rentals[0].lastSign = projects[0].rentals[0].startedAt;
  await show();
  expect(bar()!.textContent).toContain("alpha10 min11.8 credits");
  expect(block()!.textContent).toContain("Today 20 of 100 credits");
  expect(page()!.textContent).toContain("$1.00 of $5 today");
  expect(page()!.textContent).toContain("20 credits of 100 credits today, 40 credits in 30 days.");
  await click(bar()!);
  expect(popover()!.textContent).toContain("Only that session, or you at Higgsfield, can switch it off.");
  expect(button("Switch off now", popover()!)).toBeUndefined();
});
