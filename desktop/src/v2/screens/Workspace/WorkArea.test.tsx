// @vitest-environment happy-dom
// #13938 drill leg: a remote seat's Changes tab reads its real worktree over ssh — the shared
// remote view in place of the old NotWired line — and ssh down shows unreachable, never clean.
// Runner tests use the hub transport and terminal double, with IPC discovery scoped to the fixture.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { HubClient, type Message, type Peer, type HubEvent } from "../../../shared/api/client";
import type { RemoteSeatSnapshot } from "../../../features/code/remoteSeatApi";
import type { SeatView } from "./seatModel";
import { TerminalPane } from "../../../features/workspace/TerminalPane";
import { installResizeObserver, makeTerminalDouble } from "../../../features/workspace/terminalDouble";
import { DEFAULT_PANES, WorkspacePanesContext, type WorkspacePanes } from "./panes";
import { SeatPaneHosts } from "./SeatPane";
import { SeatActivity } from "./SeatActivity";
import { SeatGrid } from "./SeatGrid";
import { WorkArea, type WorkTab } from "./WorkArea";

// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const REMOTE_SEAT: SeatView = {
  key: "codex-8:trantor", session: "codex-8:trantor", agent: "codex-8", label: "codex-8", brand: "codex",
  machine: "remotehost", presence: "working", words: "working", isOrchestrator: false,
  target: { key: "codex-8:trantor", session: "codex-8:trantor", agent: "codex-8", label: "codex-8", brand: "codex", online: true, isOrchestrator: false, machine: "remotehost" },
};
const LOCAL_SEAT: SeatView = { ...REMOTE_SEAT, machine: undefined, target: { ...REMOTE_SEAT.target, machine: undefined } };
const DIFF = { diff: null, error: null };

const snapshot: RemoteSeatSnapshot = {
  machine: "remotehost", branch: "seat/codex-8", upstream: null, ahead: 1, behind: null, base: "abc1234",
  status: [{ path: "bin/cli.mjs", x: " ", y: "M" }, { path: "lib/new.mjs", x: "?", y: "?" }],
  counts: [{ path: "bin/cli.mjs", plus: 2, minus: 1 }],
  committed: [{ path: "bin/cli.mjs", plus: 2, minus: 1 }], log: [],
};

let commands: string[];
let transcript: string | null;
installResizeObserver();
let ssh: string | null;
let failure: string | null;
let host: HTMLDivElement;
let root: Root;
const flush = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 25)); });

beforeEach(() => {
  transcript = JSON.stringify([{ role: "assistant", text: "Verified local turn" }]);
  commands = []; ssh = "remotehost"; failure = null;
  const mem = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, v); },
    removeItem: (k: string) => { mem.delete(k); }, clear: () => mem.clear(), key: () => null, length: 0,
  });
  mockIPC((command, payload) => {
    commands.push(command);
    if (command === "identity_name") return "operator";
    if (command === "own_machine_names") return [];
    if (command === "herdr_seats") return JSON.stringify([{ project: "trantor", kind: "herdr", agent: "codex-8", surface: "local" }]);
    if (command === "remote_herdr_surface") return "remote";
    if (command === "session_transcript") return transcript;
    if (command === "machine_ssh") return ssh;
    if (command === "remote_seat_snapshot") { if (failure) throw new Error(failure); return JSON.stringify(snapshot); }
    if (command === "remote_file_patch") {
      // SAFETY: mockIPC types payload as unknown; remote_file_patch is invoked with named args.
      const path = ((payload ?? {}) as { path?: string }).path ?? "bin/cli.mjs";
      return JSON.stringify({ patch: `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+remote change\n`, truncated: false });
    }
    if (command === "remote_file_body") return JSON.stringify({ text: "remote body\n", bytes: 12, truncated: false });
    return null;
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); clearMocks(); vi.unstubAllGlobals(); });

const mount = async (seat: SeatView, tab: WorkTab = "changes") => {
  // The client only feeds Approval/SeatMessage, both off with showActions false.
  const idleClient = new HubClient("http://hub.test");
  await act(async () => {
    root.render(<WorkArea client={idleClient} project="trantor" seat={seat} holds={[]} diff={DIFF} tab={tab}
      messageRef={{ current: null }} onDecided={() => {}} showActions={false}
      onBrowserLoading={() => {}} browserMax={false} onBrowserMax={() => {}} />);
  });
  await flush();
};

describe("the Changes tab of a seat on another machine", () => {
  it("reads its real worktree over ssh and shows the diff with the shared renderer", async () => {
    await mount(REMOTE_SEAT);
    expect(host.textContent).toContain("codex-8's worktree on remotehost, read only");
    expect(host.querySelector('[data-diff-scroll]')?.textContent).toContain("remote change");
    expect(commands).toContain("machine_ssh");
    expect(commands).toContain("remote_seat_snapshot");
    expect(commands).toContain("remote_file_patch");
    // Read-only over the remote bridge: no local git or editor commands mount for a remote seat.
    expect(commands.some(c => /^(git_|file_|seat_diff)/.test(c))).toBe(false);
    expect(host.textContent).not.toContain("not readable from here");
  });

  it("says unreachable when ssh is down, never clean", async () => {
    failure = "unreachable: SSH connection refused";
    await mount(REMOTE_SEAT);
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("unreachable: SSH connection refused");
    expect(host.textContent).not.toContain("No changed files");
  });

  it("keeps local seats on the local diff view, no ssh involved", async () => {
    await mount(LOCAL_SEAT);
    await flush();
    expect(host.textContent).toContain("Reading codex-8's changes");
    expect(commands.some(c => c === "machine_ssh" || c.startsWith("remote_"))).toBe(false);
  });
});

type RunnerReply = { peers: Peer[] } | { messages: Message[] } | { events: HubEvent[] } | { ok: true; id: number };

function runnerFixture(initial: SeatView, forbidden = false, draft?: { text: string; nonce: number }) {
  const terminal = makeTerminalDouble();
  const panes: WorkspacePanes = { ...DEFAULT_PANES, TerminalPane: props => {
    if (props.deps) terminal.deps.surfaceFor = props.deps.surfaceFor;
    return <TerminalPane {...props} deps={terminal.deps} />;
  } };
  const sent: unknown[] = [];
  const paths: string[] = [];
  const peer = { session: initial.session, project: "trantor", machine: initial.machine };
  const client = new HubClient("http://hub.test", async ({ path, body }) => {
    paths.push(path);
    const json = (value: RunnerReply) => ({ status: 200, body: JSON.stringify(value) });
    if (path === "/peers") return json({ peers: [peer] });
    if (path === "/send") sent.push(JSON.parse(body ?? "{}"));
    if (path.startsWith("/inbox")) {
      if (forbidden) return { status: 403, body: '{"error":"forbidden"}' };
      return json({ messages: [
        { id: 1, from: "operator", to: peer.session, project: "trantor", ts: 1, text: "Runner mail" },
        { id: 2, from: "operator", to: "other:trantor", project: "trantor", ts: 2, text: "Wrong seat" },
      ] });
    }
    if (path.startsWith("/events")) return json({ events: [
      { id: 1, type: "message", project: "trantor", by: "operator", toSession: peer.session, ts: 1, text: "Allowed preview" },
      { id: 2, type: "message", project: "other", by: "operator", toSession: peer.session, ts: 2, text: "Wrong project" },
    ] });
    return json({ ok: true, id: sent.length });
  });
  const messageRef = { current: null };
  const show = (seat = initial, view: "focus" | "developer" | "grid" | "changes" = "focus") => act(async () => {
    const props = { client, project: "trantor", seat, holds: [], messageRef, onDecided: () => {} };
    root.render(<WorkspacePanesContext.Provider value={panes}>
      <SeatPaneHosts client={client} project="trantor" seats={[seat]} selectedKey={seat.key} messageRef={messageRef} draft={draft}
        session={{ chat: null, face: "chat", onFace: () => {} }}>
        {view === "developer" ? <SeatActivity {...props} /> :
          view === "grid" ? <SeatGrid project="trantor" seats={[seat]} layout="grid" selectedKey={seat.key} needs={{}} onFocus={() => {}} /> :
          <WorkArea {...props} diff={DIFF} tab={view === "changes" ? "changes" : "terminal"}
            onBrowserLoading={() => {}} browserMax={false} onBrowserMax={() => {}} />}
      </SeatPaneHosts>
    </WorkspacePanesContext.Provider>);
  });
  return { show, terminal, sent, paths, peer };
}

const input = () => host.querySelector<HTMLInputElement>("#v2-seatmsg")!;
const type = (value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input(), value);
  input().dispatchEvent(new Event("input", { bubbles: true }));
});
const face = (name: string) => [...host.querySelectorAll<HTMLButtonElement>('[aria-label="Session view"] button')].find(b => b.textContent === name)!;
const flip = (name: string) => act(async () => face(name).click());
const send = () => act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Send to codex-8"]')!.click());

describe("runner session faces", () => {
  it.each([LOCAL_SEAT, REMOTE_SEAT])("sends each marker once to the bus with machine $machine", async seat => {
    const { show, terminal, sent, paths } = runnerFixture(seat);
    await show();
    const where = seat.machine ? "remote" : "local";
    expect(terminal.attached).toEqual([where]);
    expect(terminal.attachedMachines).toEqual([seat.machine ?? null]);
    expect(face("Terminal").getAttribute("aria-pressed")).toBe("true");
    expect(host.textContent).toContain("next turn");
    expect(commands).not.toContain("session_transcript");
    expect(paths).toEqual([]);
    const composer = input();
    const hit = vi.spyOn(document, "elementFromPoint").mockReturnValue(host.querySelector("[data-pane] > div"));
    await act(async () => {
      terminal.emitData("x");
      terminal.emitDragDrop({ type: "drop", position: { x: 1, y: 1 }, paths: ["/file"] });
    });
    hit.mockRestore();
    expect(terminal.written).toEqual([]);
    await type(where + " terminal");
    await act(async () => {
      composer.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Enter" }));
      composer.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Enter" }));
    });
    await type(where + " chat");
    await flip("Chat");
    expect(input()).toBe(composer);
    expect(input().value).toBe(where + " chat");
    expect(host.querySelectorAll("input")).toHaveLength(1);
    expect(host.querySelector("[data-pane]")?.closest("[inert]")).toBeTruthy();
    expect(host.textContent).toContain("next turn");
    if (seat.machine) {
      expect(commands).not.toContain("herdr_seats");
      expect(commands).not.toContain("session_transcript");
      expect(paths).toContain("/inbox?session=codex-8%3Atrantor&since=0&peek=1");
      expect(host.textContent).toContain("Runner messages · inbox");
      expect(host.textContent).toContain("Runner mail");
      expect(host.textContent).not.toContain("Wrong seat");
    } else {
      expect(commands).not.toContain("remote_herdr_surface");
      expect(host.textContent).toContain("Verified local turn");
      expect(paths.some(path => path.startsWith("/inbox"))).toBe(false);
    }
    await send();
    await flip("Terminal");
    expect(sent).toEqual(["terminal", "chat"].map(label => ({
      from: "operator", to: seat.session, project: "trantor", text: where + " " + label,
    })));
    expect(commands.some(c => ["pane_send", "term_write", "chat_watch"].includes(c))).toBe(false);
    expect(terminal.attached).toHaveLength(1);
  });

  it("keeps one composer and terminal through layout changes and refuses a moved peer", async () => {
    const { show, terminal, sent, peer } = runnerFixture(LOCAL_SEAT, false, { text: "local draft", nonce: 1 });
    await show();
    const composer = input();
    expect(composer.value).toBe("local draft");
    await flip("Chat");
    for (const layout of ["grid", "developer", "changes", "focus"] as const) {
      await show(LOCAL_SEAT, layout);
      expect(input()).toBe(composer);
      expect(input().value).toBe("local draft");
    }
    expect(face("Chat").getAttribute("aria-pressed")).toBe("true");
    peer.machine = REMOTE_SEAT.machine;
    await send();
    expect(sent).toEqual([]);
    expect(host.textContent).toContain("not sent");
    await show(REMOTE_SEAT);
    expect(input().value).toBe("");
    expect(face("Terminal").getAttribute("aria-pressed")).toBe("true");
    expect(host.textContent).not.toContain("Verified local turn");
    expect(terminal.attached).toEqual(["local", "remote"]);
  });

  it("sends from each Split composer to its own peer, regardless of the selected seat", async () => {
    const other = "codex-9:trantor";
    const remote = { ...REMOTE_SEAT, agent: "codex-9", key: other, session: other,
      target: { ...REMOTE_SEAT.target, agent: "codex-9", key: other, session: other } };
    const seats = [LOCAL_SEAT, remote];
    const sent: Message[] = [];
    const client = new HubClient("http://hub.test", async ({ path, body }) => {
      if (path === "/send") sent.push(JSON.parse(body ?? "{}"));
      const reply = path === "/peers" ? { peers: seats.map(s => s.target) } : { ok: true, id: sent.length };
      return { status: 200, body: JSON.stringify(reply) };
    });
    await act(async () => root.render(<WorkspacePanesContext.Provider value={{ ...DEFAULT_PANES, TerminalPane: () => null }}>
      <SeatPaneHosts project="trantor" client={client} selectedKey={LOCAL_SEAT.key} seats={seats}
        messageRef={{ current: null }} session={{ chat: null, face: "chat", onFace: () => {} }}>
        <SeatGrid project="trantor" seats={seats} selectedKey={LOCAL_SEAT.key} layout="split" needs={{}} onFocus={() => {}} />
      </SeatPaneHosts>
    </WorkspacePanesContext.Provider>));
    const inputs = [...host.querySelectorAll<HTMLInputElement>(".v2-composer input")];
    expect(new Set(inputs.map(el => el.id)).size).toBe(2);
    for (const [i, el] of inputs.entries()) {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(el, "marker " + i);
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => { el.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Enter" })); });
    }
    expect(sent.map(m => [m.to, m.text])).toEqual([[LOCAL_SEAT.session, "marker 0"], [other, "marker 1"]]);
  });

  it("uses only project previews for this recipient when transcript and inbox are unavailable", async () => {
    transcript = null;
    const { show, paths } = runnerFixture(LOCAL_SEAT, true);
    await show();
    await flip("Chat");
    expect(paths).toEqual(["/inbox?session=codex-8%3Atrantor&since=0&peek=1", "/events?project=trantor&type=message"]);
    expect(host.textContent).toContain("Runner messages · project previews");
    expect(host.textContent).toContain("Allowed preview");
    expect(host.textContent).not.toContain("Wrong project");
  });

  it("keeps helper terminal input live and never gives it a runner composer", async () => {
    const helper = { ...LOCAL_SEAT, isHelper: true };
    const { show, terminal } = runnerFixture(helper);
    await show();
    await act(async () => { terminal.emitData("x"); });
    expect(terminal.written).toEqual([{ sub: 42, data: "x" }]);
    expect(input()).toBeNull();
    expect(face("Chat")).toBeUndefined();
  });
});
