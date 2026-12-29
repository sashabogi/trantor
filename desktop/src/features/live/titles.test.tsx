// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { LiveMedia } from "./LiveMedia";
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
it("labels each legacy film, sound and picture, including comparison choices", async () => {
  const host = document.createElement("div"), root = createRoot(host);
  const send = vi.fn(async () => {});
  try {
    await act(async () => root.render(<LiveMedia item={legacyItem()} actions={{ send, draft: async () => {} }} onCompare={() => {}} footer={extra => extra} />));
    const names = Array.from(host.querySelectorAll("article strong"), node => node.textContent);
    expect(names).toEqual(["Director's cut", "Light the path", "Quiet room", "First frame"]);
    const checks = host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
    await act(async () => checks[0].click()); await act(async () => checks[1].click());
    await act(async () => host.querySelector<HTMLButtonElement>(".live-primary")!.click());
    expect(Array.from(host.querySelectorAll("figcaption strong"), node => node.textContent)).toEqual(["Director's cut", "Light the path"]);
    await act(async () => host.querySelectorAll<HTMLButtonElement>("figcaption button")[1].click());
    expect(send).toHaveBeenCalledWith("Keep this one: Light the path");
  } finally { await act(async () => root.unmount()); }
});
it("gives running and finished legacy items names in the overview even without files", async () => {
  const host = document.createElement("div"), root = createRoot(host);
  const running = legacyItem(), finished = parseItems([{ ...legacyItem("two", "done"), title: "", entries: [] }])[0];
  const api = createLiveApi("http://unused.test", async () => { throw new Error("No files should load"); });
  try {
    await act(async () => root.render(<LivePanel items={[running, finished]} api={api} area={{ open: true, view: "live", placement: "side", width: 400, seen: [], dismissed: [] }} change={() => {}} close={() => {}} actions={{ send: async () => {}, draft: async () => {} }} />));
    expect(host.querySelector(".live-card strong")?.textContent).toBe("Director's cut");
    expect(host.querySelector(".live-finished button span")?.textContent).toContain("Without a name");
  } finally { await act(async () => root.unmount()); }
});
