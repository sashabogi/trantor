// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { HubClient } from "../../../shared/api/client";
import { TicketsPage } from "./TicketsPage";

// SAFETY: React reads its test flag from globalThis.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement;
let root: Root;
beforeEach(() => { host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });

const group = (name: string) => host.querySelector(`[aria-label="New tickets in ${name}"]`);
const button = (name: string, label: string) => {
  const found = [...group(name)?.querySelectorAll("button") ?? []].find(b => b.textContent === label);
  if (!found) throw new Error(`Missing ${label} for ${name}`);
  return found;
};
const chosen = (name: string) => group(name)?.querySelector('[aria-pressed="true"]')?.textContent;
const mount = async (setCaptureMode = vi.fn(async () => ({}))) => {
  const client = new HubClient("http://hub.test");
  vi.spyOn(client, "policy").mockResolvedValue({ autonomy: {}, links: [], capture: { "*": "auto", held: "ask", crew: "roster" }, captureLocked: ["covered"] });
  vi.spyOn(client, "setCaptureMode").mockImplementation(setCaptureMode);
  await act(async () => root.render(<TicketsPage client={client} project="open" projects={["held", "covered", "crew"]} />));
  return setCaptureMode;
};

it("lists the open project first and shows automatic unless a project was changed", async () => {
  await mount();
  expect([...host.querySelectorAll("[data-settings-control]")].map(row => row.getAttribute("data-settings-control")))
    .toEqual(["open", "covered", "crew", "held"]);
  expect(chosen("open")).toBe("Approve automatically");
  expect(chosen("held")).toBe("Stop and ask me");
  expect(host.textContent).toContain("Tickets from people added to this project skip approval.");
});

it("saves one project's choice", async () => {
  const save = await mount();
  await act(async () => button("open", "Stop and ask me").click());
  expect(save.mock.calls).toEqual([["open", "ask"]]);
  expect(chosen("open")).toBe("Stop and ask me");
  expect(chosen("held")).toBe("Stop and ask me");
  expect(host.querySelector('[role="status"]')?.textContent).toBe("Saved.");
});

it("keeps the old choice and says why when the hub refuses", async () => {
  await mount(vi.fn(async () => { throw new Error("owner role required"); }));
  await act(async () => button("held", "Approve automatically").click());
  expect(chosen("held")).toBe("Stop and ask me");
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("held was not changed: Error: owner role required");
});

it("a project with a stand-in orchestrator always asks", async () => {
  const save = await mount();
  expect(chosen("covered")).toBe("Stop and ask me");
  expect(button("covered", "Approve automatically").disabled).toBe(true);
  expect(save).not.toHaveBeenCalled();
});
