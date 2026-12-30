// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { mockIPC, clearMocks } from "@tauri-apps/api/mocks";
import { LivePanel } from "./LivePanel";
import { LivePage } from "./LivePage";
import { createLiveApi } from "./api";
import type { LiveItem } from "./model";
// SAFETY: React's test flag enables act checks in this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const item: LiveItem = { id: "job", project: "alpha", title: "Practice pictures", by: "seat-1", machine: "rented GPU", place: "on a rented machine", kind: "job", state: "stopped", step: "Round 6", stepNumber: 6, stepTotal: 10, progress: .6, startedAt: 1, updatedAt: 2, endedAt: 2, costText: "$3.40", leftText: "", note: "", problem: { title: "The machine stopped responding.", lines: ["Round 6 was saved."] }, offers: ["Go on from round 6", "Use another machine"], savedIn: "", url: "", log: [], entries: [], rev: 1 };
it("stopped work stays with its offers, and only opening Plain log fetches the log", async () => {
  const requests: string[] = [], sent: string[] = [];
  const api = createLiveApi("http://hub.test", async args => { if (args.path.startsWith("/live/library")) return { status: 404, body: "" }; requests.push(args.path); return { status: 200, body: JSON.stringify({ item: { ...item, log: ["Saved round 6."] } }) }; });
  const host = document.createElement("div"), root = createRoot(host);
  try {
    await act(async () => root.render(<LivePanel api={api} items={[item]} area={{open:true,view:"live",placement:"side",width:700,seen: [], dismissed: []}} change={() => {}} close={() => {}} actions={{send:async text => { sent.push(text); },draft:async () => {}}} />));
    expect(requests).toEqual(["/live/seen"]); expect(host.textContent).toContain("The machine stopped responding.");
    await act(async () => [...host.querySelectorAll("button")].find(b => b.textContent === "Go on from round 6")?.click());
    expect(sent).toEqual(["Go on from round 6"]);
    await act(async () => { const log = host.querySelector<HTMLDetailsElement>("details.live-log")!; log.open = true; log.dispatchEvent(new Event("toggle")); });
    expect(requests).toEqual(["/live/seen", "/live/item?project=alpha&id=job"]); expect(host.textContent).toContain("Saved round 6.");
  } finally { await act(async () => root.unmount()); }
});
it("Live page uses the project's existing browser page and refuses remote URLs", async () => {
  const calls: string[] = [];
  mockIPC(cmd => { calls.push(cmd); return { url: "http://localhost:4000/old", pages: [{id:"one"}] }; });
  const host = document.createElement("div"), root = createRoot(host);
  try {
    await act(async () => root.render(<LivePage item={{...item,kind:"page",url:"http://localhost:4000/new"}}>Browser region</LivePage>));
    expect(calls).toEqual(["browser_state", "browser_navigate"]);
    calls.length = 0;
    await act(async () => root.render(<LivePage item={{...item,kind:"page",url:"https://remote.example"}}>Browser region</LivePage>));
    expect(calls).toEqual([]); expect(host.textContent).toContain("This page could not open.");
  } finally { await act(async () => root.unmount()); clearMocks(); }
});
