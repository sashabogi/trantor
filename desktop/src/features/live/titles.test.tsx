// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { LivePanel } from "./LivePanel";
import { parseItems } from "./model";
import { createLiveApi } from "./api";

// SAFETY: React uses this flag to check act boundaries in the DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function legacyItem(id = "one", state = "running") {
  return parseItems([{ id, project: "alpha", kind: "media", state, title: " \t ", entries: [
    { id: "film", type: "film", name: "light-the-path.mp4", title: "" },
    { id: "sound", type: "sound", name: "quiet_room.wav", title: " " },
    { id: "picture", type: "image", name: "first-frame.png" },
    { id: "named", type: "film", name: "second.mp4", title: "Director's cut" },
  ] }])[0];
}
it("labels each legacy film, sound and picture as a version, also when two are compared", async () => {
  const host = document.createElement("div"), root = createRoot(host);
  const api = createLiveApi("http://old.test", async () => ({ status: 404, body: "" }));
  try {
    await act(async () => root.render(<LivePanel items={[legacyItem()]} api={api} area={{ open: true, view: "live", placement: "wide", width: 400, seen: [], dismissed: [] }} change={() => {}} close={() => {}} actions={{ send: async () => {}, draft: async () => {} }} />));
    expect(Array.from(host.querySelectorAll(".live-versions li p:nth-of-type(2)"), node => node.textContent)).toEqual(["Director's cut", "First frame", "Quiet room", "Light the path"]);
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Compare version 1 with version 4"]')!.click());
    expect(Array.from(host.querySelectorAll("figcaption p"), node => node.textContent)).toEqual(["Director's cut", "Light the path"]);
    expect(host.textContent).not.toContain("Go back to this one");
  } finally { await act(async () => root.unmount()); }
});
it("gives running and finished legacy items names in the overview even without files", async () => {
  const host = document.createElement("div"), root = createRoot(host);
  const running = legacyItem(), finished = parseItems([{ ...legacyItem("two", "done"), title: "", entries: [] }])[0];
  const api = createLiveApi("http://unused.test", async () => ({ status: 404, body: "" }));
  try {
    await act(async () => root.render(<LivePanel items={[running, finished]} api={api} area={{ open: true, view: "live", placement: "side", width: 400, seen: [], dismissed: [] }} change={() => {}} close={() => {}} actions={{ send: async () => {}, draft: async () => {} }} />));
    expect(host.querySelector(".live-card strong")?.textContent).toBe("Director's cut");
    expect(host.querySelector(".live-finished button span")?.textContent).toContain("Without a name");
  } finally { await act(async () => root.unmount()); }
});
