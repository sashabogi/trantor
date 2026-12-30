// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { createConfigApi, type ConfigEntry, type ConfigInvoke } from "../../../shared/api/config";
import { GraphPage } from "./GraphPage";
import { filterSections } from "./sections";

afterEach(() => { vi.unstubAllGlobals(); });
it("shows who names the parts in words, saves a pick, and goes back to the default by taking the setting away", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const ran: string[] = [], now = new Map([["projects.shop.map.namer", ""], ["projects.other.map.namer", "codex"]]);
  // SAFETY: the config api asks for the string its command prints; this fake answers with exactly that.
  const run = (async (_: string, input: { args: string[] }) => {
    const [, , verb, key, given] = input.args;
    if (verb !== "get") ran.push([verb, key, given].filter(Boolean).join(" "));
    const usual = "", value = verb === "set" ? String(JSON.parse(given)) : verb === "unset" ? usual : now.get(key) ?? "";
    now.set(key, value);
    return JSON.stringify({ key, type: "string", default: usual, doc: "", value, configured: value !== usual } satisfies ConfigEntry);
  }) as ConfigInvoke;
  const host = document.createElement("div"), root = createRoot(host), api = createConfigApi(run);
  await act(async () => root.render(<GraphPage project="shop" projects={["other", "shop"]} api={api} />));
  const select = (title: string) => host.querySelector<HTMLSelectElement>(`select[aria-label="${title}"]`)!;
  const pick = (title: string, value: string) => act(async () => { select(title).value = value; select(title).dispatchEvent(new Event("change", { bubbles: true })); });
  expect(select("Who names the parts").selectedOptions[0].textContent).toBe("No agent, folder and file names only");
  await pick("Who names the parts", "kimi"); await pick("Who names the parts", "");
  expect(ran).toEqual(['set projects.shop.map.namer "kimi"', "unset projects.shop.map.namer"]);
  await act(async () => { const all = host.querySelector("select")!; all.value = "other"; all.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(select("Who names the parts").value).toBe("codex");
  act(() => root.unmount());
});
it("is found by what a person would type", () => {
  for (const query of ["graph", "map of the project", "who names the parts"]) expect(filterSections(query).map(s => s.id), query).toContain("graph");
});
