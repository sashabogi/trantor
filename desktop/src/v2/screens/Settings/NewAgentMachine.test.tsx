// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createConfigApi, type ConfigInvoke } from "../../../shared/api/config";
import { saveCrewPreferences } from "../Workspace/crewPreferences";
import { NewAgentMachine } from "./NewAgentMachine";
import { filterSections } from "./sections";

// SAFETY: React reads this test-only flag to enable act warnings.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement;
let root: Root;
let calls: string[][];
let values: Map<string, string>;
let refusal: string;
const run: ConfigInvoke = async <T,>(_command: string, payload?: Parameters<ConfigInvoke>[1]) => {
  // SAFETY: createConfigApi supplies this argument envelope.
  const [verb, key, raw] = (payload as { args: string[] }).args.slice(2);
  calls.push(raw === undefined ? [verb, key] : [verb, key, raw]);
  if (verb !== "get" && refusal) throw new Error(refusal);
  if (verb === "set") values.set(key, JSON.parse(raw));
  if (verb === "unset") values.delete(key);
  // SAFETY: invoke transports JSON stdout rather than parsed records.
  return JSON.stringify({ key, value: values.get(key) ?? "", configured: values.has(key) }) as T;
};
const api = createConfigApi(run);
const machines = [{ label: "buildbox", name: "Build server", ssh: "builder" }, { label: "studio", name: "Studio", ssh: "studio" }];
beforeEach(() => {
  const memory = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => memory.get(key) ?? null, setItem: (key: string, value: string) => memory.set(key, value) });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  calls = []; values = new Map(); refusal = "";
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });
const render = () => act(async () => root.render(<NewAgentMachine api={api} machines={machines} local="laptop" project="alpha" projects={["alpha", "beta"]} />));
const select = (label: string) => host.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)!;
const texts = (label: string) => [...select(label).options].map(option => option.textContent);
const pick = (label: string, value: string) => act(async () => { select(label).value = value; select(label).dispatchEvent(new Event("change", { bubbles: true })); });

it("offers this machine and every added one, and saves the choice for all projects", async () => {
  await render();
  expect(texts("New agents start on")).toEqual(["This machine", "Build server", "Studio"]);
  expect(select("New agents start on").value).toBe("here");
  await pick("New agents start on", "buildbox");
  expect(calls).toContainEqual(["set", "seatMachine", '"buildbox"']);
  expect(select("New agents start on").value).toBe("buildbox");
  await pick("New agents start on", "here");
  expect(calls).toContainEqual(["set", "seatMachine", '"here"']);
});
it("lets one project differ and go back to the choice for every project", async () => {
  await render();
  expect(texts("New agents of alpha start on")).toEqual(["Same as every project", "This machine", "Build server", "Studio"]);
  await pick("New agents of alpha start on", "studio");
  expect(calls).toContainEqual(["set", "projects.alpha.seatMachine", '"studio"']);
  await pick("New agents of alpha start on", "");
  expect(calls).toContainEqual(["unset", "projects.alpha.seatMachine"]);
  await pick("Project", "beta");
  expect(calls).toContainEqual(["get", "projects.beta.seatMachine"]);
});
it("shows a saved machine that is no longer added, and one that is this computer", async () => {
  values.set("seatMachine", "old-box"); values.set("projects.alpha.seatMachine", "laptop");
  await render();
  expect(select("New agents start on").selectedOptions[0].textContent).toBe("old-box (not added)");
  expect(select("New agents of alpha start on").selectedOptions[0].textContent).toBe("This machine");
});
it("shows the machine an older app kept until a choice is saved", async () => {
  saveCrewPreferences({ visible: true, machine: "buildbox" });
  await render();
  expect(select("New agents start on").value).toBe("buildbox");
  await pick("New agents start on", "here");
  expect(select("New agents start on").value).toBe("here");
});
it("keeps the control in place and says why a choice was not saved", async () => {
  await render();
  refusal = "Use the ID of an added machine, or here";
  const control = select("New agents start on");
  control.focus();
  await pick("New agents start on", "buildbox");
  expect(host.querySelector('[role="alert"]')?.textContent).toContain(refusal);
  expect(select("New agents start on")).toBe(control);
  expect(document.activeElement).toBe(control);
  expect(control.value).toBe("here");
});
it.each(["new agents start on", "default machine", "seatMachine", "where agents start"])("search finds Machines for %s", query => {
  expect(filterSections(query).map(section => section.id)).toContain("machines");
});
