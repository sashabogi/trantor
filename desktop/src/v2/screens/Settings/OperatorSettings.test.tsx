// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createConfigApi, type ConfigEntry, type ConfigInvoke, type ConfigValue } from "../../../shared/api/config";
import { publishTrantorCliCompatibility } from "../../../shared/api/trantorCliCompatibility";
import { AccountUsageSettings, CliUpdateSettings, LocalMachineSettings } from "./OperatorSettings";
import { PrivacyPage } from "./PrivacyPage";
import { ResourceGuardianPage } from "./ResourceGuardianPage";
import { filterSections } from "./sections";

// SAFETY: React reads this test-only flag to enable act warnings.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement;
let root: Root;
let calls: string[][];
let failure: string;
let rows: Map<string, ConfigEntry>;
let denied: { id: string; value: string }[];
const defaults: [string, ConfigEntry["type"], ConfigValue][] = [
  ["lowBalance.USD", "number", 5], ["lowBalance.EUR", "number", 5], ["lowBalance.CNY", "number", 35],
  ["lowQuotaPct", "number", 15], ["publishUsage", "boolean", true], ["updateCheck", "boolean", true],
  ["updateDesktopNotify", "boolean", false], ["machineLabel", "string", "office-mac"], ["healthHeartbeat", "boolean", true],
  ["diskCleanSimulators", "boolean", true], ["diskSimulatorIdleDays", "number", 3],
  ["resourceGuardian.dryRun", "boolean", true], ["resourceGuardian.treeBytes", "number", 8 * 1024 ** 3],
  ["resourceGuardian.keep", "string[]", ["herdr", "sshd"]],
  ...["sampleMs", "orphanMs", "orphanBytes", "swapGrowthBytes", "swapWindowMs", "pressureMs", "pressureMinBytes", "stopIntervalMs", "psiSomeAvg10", "graceMs"].map(key => ["resourceGuardian." + key, "number", 1000] satisfies [string, ConfigEntry["type"], ConfigValue]),
];
const run: ConfigInvoke = async <T,>(command: string, payload?: Parameters<ConfigInvoke>[1]) => {
  expect(command).toBe("config_command");
  // SAFETY: createConfigApi supplies the tested CLI argument envelope at this fake invoke boundary.
  const args = (payload as { args: string[] }).args.slice(2);
  calls.push(args);
  if (failure) throw new Error(failure);
  const [verb, key, raw] = args;
  let result;
  if (verb === "get") {
    if (!rows.has(key)) throw new Error(`Missing fixture ${key}`);
    result = rows.get(key);
  } else if (verb === "set") {
    const old = rows.get(key)!;
    // SAFETY: values are JSON encoded by the typed configSet method under test.
    const value = JSON.parse(raw) as ConfigValue;
    result = { ...old, value, configured: true }; rows.set(key, result);
  } else if (verb === "list") {
    result = { path: "/bus/config.json", settings: [...rows.values()], schema: [], seatEnvFiles: [], runnerLimits: [] };
  } else if (verb === "deny") {
    if (key === "add") denied.push({ id: "new-id", value: raw });
    if (key === "remove") denied = denied.filter(entry => entry.id !== raw);
    result = { path: "/bus/leak-deny.txt", count: denied.length, entries: denied.map(entry => {
      const masked = `${entry.value[0]}*** (${entry.value.length} chars)`;
      return args.includes("--reveal") ? { ...entry, masked } : { id: entry.id, masked };
    }) };
  } else throw new Error(`Unexpected config call ${args.join(" ")}`);
  // SAFETY: invoke transports JSON stdout rather than parsed records.
  return JSON.stringify(result) as T;
};
let api = createConfigApi(run);
beforeEach(() => {
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  calls = []; failure = ""; denied = [{ id: "original-id", value: "PrivateClient" }];
  rows = new Map(defaults.map(([key, type, value]) => [key, { key, type, value, default: value, configured: false, doc: `Help for ${key}` }]));
  api = createConfigApi(run);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });
const render = (node: ReactNode) => act(async () => root.render(node));
const click = (name: string) => act(async () => {
  const button = [...host.querySelectorAll<HTMLButtonElement>("button")].find(item => item.textContent === name || item.getAttribute("aria-label") === name);
  expect(button, name).toBeTruthy(); button!.click();
});
function field(label: string) {
  const element = [...host.querySelectorAll<HTMLLabelElement>("label")].find(item => item.textContent === label);
  // SAFETY: Input and Textarea render label/htmlFor with a form control of these DOM types.
  return document.getElementById(element!.htmlFor) as HTMLInputElement | HTMLTextAreaElement;
}
function input(label: string, value: string) {
  const element = field(label);
  act(() => {
    Object.getOwnPropertyDescriptor(element.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, "value")!.set!.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it.each([
  ["lowBalance.USD", "Low balance (USD)", "5", "7.5"], ["lowBalance.EUR", "Low balance (EUR)", "5", "8"],
  ["lowBalance.CNY", "Low balance (CNY)", "35", "40"], ["lowQuotaPct", "Low quota (%)", "15", "20"],
])("reads and writes %s through invoke", async (key, title, initial, next) => {
  await render(<AccountUsageSettings api={api} />);
  expect(field(title).value).toBe(initial); expect(calls).toContainEqual(["get", key]);
  input(title, next); await click(`Save ${title}`);
  expect(calls).toContainEqual(["set", key, next]); expect(field(title).value).toBe(next);
});
it.each([
  ["publishUsage", "Publish usage", true], ["updateCheck", "Check for CLI updates at session start", true],
  ["updateDesktopNotify", "Desktop notice for CLI updates", false], ["healthHeartbeat", "Health heartbeat", true],
  ["diskCleanSimulators", "Clean simulators", true],
] as const)("reads and writes %s with the correct default", async (key, title, initial) => {
  await render(<><AccountUsageSettings api={api} /><CliUpdateSettings api={api} /><LocalMachineSettings api={api} /></>);
  const toggle = host.querySelector(`[aria-label="${title}"][role="switch"]`)!;
  expect(toggle.getAttribute("aria-checked")).toBe(String(initial));
  expect(calls).toContainEqual(["get", key]); await click(title);
  expect(calls).toContainEqual(["set", key, String(!initial)]);
  expect(toggle.getAttribute("aria-checked")).toBe(String(!initial));
});
it("displays machine label read-only and explains the hostname fallback", async () => {
  await render(<LocalMachineSettings api={api} />);
  expect(host.textContent).toContain("office-mac");
  expect(host.querySelector('[data-settings-key="machineLabel"]')?.querySelector("input")).toBeNull();
  expect(host.querySelector('[data-settings-key="diskSimulatorIdleDays"] input')).toBeTruthy();
  rows.set("machineLabel", { ...rows.get("machineLabel")!, value: "" });
  await render(null); await render(<LocalMachineSettings api={api} />);
  expect(host.textContent).toContain("uses this machine’s hostname");
  expect(calls.filter(args => args[0] === "set")).toEqual([]);
});
it("converts GiB to bytes, changes guardian mode both ways and edits the keep list", async () => {
  await render(<ResourceGuardianPage api={api} />);
  expect(field("Per-tree memory cap (GiB)").value).toBe("8");
  input("Per-tree memory cap (GiB)", "2.5"); await click("Save Per-tree memory cap (GiB)");
  expect(calls).toContainEqual(["set", "resourceGuardian.treeBytes", String(2.5 * 1024 ** 3)]);
  await click("Stop runaway workers"); expect(calls).toContainEqual(["set", "resourceGuardian.dryRun", "false"]);
  await click("Report only (dry run)"); expect(calls).toContainEqual(["set", "resourceGuardian.dryRun", "true"]);
  expect(field("Keep list").value).toBe("herdr\nsshd"); input("Keep list", "herdr\nmy-worker\n"); await click("Save keep list");
  expect(calls).toContainEqual(["set", "resourceGuardian.keep", '["herdr","my-worker"]']);
  expect(host.textContent).toContain("Built-in exemptions always apply");
  for (const [key] of defaults.slice(12)) expect(host.textContent).toContain(key.split(".")[1]);
  expect(calls).toContainEqual(["list"]);
  expect(host.querySelectorAll('input[type="number"]')).toHaveLength(1);
});
it("masks deny entries, reveals only on request, adds and removes by stable ID", async () => {
  await render(<PrivacyPage api={api} />);
  expect(calls).toEqual([["deny", "list"]]);
  expect(host.textContent).toContain("1 entry"); expect(host.textContent).toContain("P*** (13 chars)");
  expect(host.innerHTML).not.toContain("PrivateClient");
  await click("Reveal entries"); expect(calls).toContainEqual(["deny", "list", "--reveal"]);
  expect(host.textContent).toContain("PrivateClient");
  await click("Reveal entries"); expect(host.innerHTML).not.toContain("PrivateClient");
  input("Name to block", "SecretName"); await click("Add name");
  expect(calls).toContainEqual(["deny", "add", "SecretName"]);
  expect(field("Name to block").value).toBe(""); expect(host.innerHTML).not.toContain("SecretName");
  expect(host.textContent).toContain("2 entries"); expect(host.textContent).toContain("S*** (10 chars)");
  await click("Remove entry 1"); expect(calls).toContainEqual(["deny", "remove", "original-id"]);
  expect(host.textContent).toContain("1 entry"); expect(host.textContent).not.toContain("P***");
  expect(host.textContent).toContain("never goes to the hub"); expect(host.textContent).toContain("when seats start there");
});
it("surfaces failed reads and writes and lets the operator retry", async () => {
  failure = "Config unavailable";
  await render(<LocalMachineSettings api={api} />);
  expect(host.querySelector('[role="alert"]')?.textContent).toContain(failure);
  failure = ""; await click("Retry Health heartbeat");
  failure = "Disk is read-only"; await click("Health heartbeat");
  expect(host.textContent).toContain(failure);
  expect(host.querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe("true");
  failure = ""; await click("Health heartbeat");
  expect(host.querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe("false");
});
it("retains a failed deny addition for retry without inventing success", async () => {
  await render(<PrivacyPage api={api} />); input("Name to block", "RetryName");
  failure = "Cannot write deny list"; await click("Add name");
  expect(host.textContent).toContain(failure); expect(field("Name to block").value).toBe("RetryName");
  expect(host.textContent).toContain("1 entry");
  failure = ""; await click("Add name"); expect(host.textContent).toContain("2 entries");
});
it.each([
  ["Low balance (USD)", "accounts"], ["Low quota (%)", "accounts"], ["Per-tree memory cap (GiB)", "guardian"], ["Guardian mode", "guardian"], ["Name to block", "privacy"],
  ["Check for CLI updates at session start", "general"], ["Desktop notice for CLI updates", "general"], ["Report only (dry run)", "guardian"], ["Remaining thresholds", "guardian"],
  ["lowBalance.USD", "accounts"], ["lowBalance.EUR", "accounts"], ["lowBalance.CNY", "accounts"],
  ["lowQuotaPct", "accounts"], ["publishUsage", "accounts"], ["updateCheck", "general"],
  ["updateDesktopNotify", "general"], ["machineLabel", "machines"], ["healthHeartbeat", "machines"],
  ["diskCleanSimulators", "machines"], ["diskSimulatorIdleDays", "machines"],
  ["leak deny", "privacy"], ["reveal", "privacy"], ["resourceGuardian.dryRun", "guardian"],
  ["resourceGuardian.treeBytes", "guardian"], ["resourceGuardian.keep", "guardian"], ["psiSomeAvg10", "guardian"],
])("finds %s on its page", (query, page) => { expect(filterSections(query).map(section => section.id)).toEqual([page]); });
it("filters controls and thresholds to matching rows", async () => {
  await render(<AccountUsageSettings api={api} query="lowBalance.EUR" />);
  expect(host.querySelectorAll("input")).toHaveLength(1); expect(field("Low balance (EUR)")).toBeTruthy();
  await render(<CliUpdateSettings api={api} query="updateDesktopNotify" />);
  expect(host.textContent).toContain("Desktop notice for CLI updates"); expect(host.textContent).not.toContain("Check for CLI updates at session start");
  await render(<ResourceGuardianPage api={api} query="psiSomeAvg10" />);
  expect(host.textContent).toContain("psiSomeAvg10"); expect(host.textContent).not.toContain("sampleMs"); expect(host.querySelector("input")).toBeNull();
});
it("refuses empty and out-of-range numbers before issuing a write", async () => {
  await render(<AccountUsageSettings api={api} />);
  input("Low quota (%)", "101"); await click("Save Low quota (%)");
  input("Low quota (%)", ""); await click("Save Low quota (%)");
  input("Low balance (USD)", "-1"); await click("Save Low balance (USD)");
  expect(calls.filter(args => args[0] === "set")).toEqual([]);
});
it("reloads saved settings and hides revealed names when Privacy is reopened", async () => {
  await render(<AccountUsageSettings api={api} />);
  input("Low balance (USD)", "12"); await click("Save Low balance (USD)");
  await render(null); await render(<AccountUsageSettings api={api} />);
  expect(field("Low balance (USD)").value).toBe("12");
  await render(<PrivacyPage api={api} />); await click("Reveal entries");
  expect(host.textContent).toContain("PrivateClient");
  await render(null); await render(<PrivacyPage api={api} />);
  expect(host.innerHTML).not.toContain("PrivateClient"); expect(calls[calls.length - 1]).toEqual(["deny", "list"]);
});
it("clears per-page older-CLI config errors and reloads when a compatibility check passes", async () => {
  failure = "trantor CLI 0.18.190 is older than this app needs (0.18.191)";
  await render(<><LocalMachineSettings api={api} /><PrivacyPage api={api} /></>);
  expect(host.querySelectorAll('[role="alert"]').length).toBeGreaterThan(0);
  expect(host.textContent).toContain("older than this app needs");

  failure = "";
  await act(async () => {
    publishTrantorCliCompatibility({ installed: "0.18.191", minimum: "0.18.191", compatible: true, reason: null });
    await Promise.resolve();
  });
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(host.textContent).toContain("office-mac");
  expect(host.textContent).toContain("1 entry");
});
