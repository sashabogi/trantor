// @vitest-environment happy-dom
// #5993: pushed status can freeze on "working", so chat re-seeds status once per
// turn_ended batch and once per chat-session-changed. Tauri/herdr seams are injected via
// ChatDeps (same pattern as TerminalPane's deps) so tests can count orchestrator_status calls.
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InvokeArgs } from "@tauri-apps/api/core";
import { Chat, type ChatDeps } from "./Chat";
import { ChatHeader } from "../../v2/screens/Workspace/ChatHeader";
import { SessionsPage } from "../../v2/screens/Settings/SessionsPage";
import { takeWorkspaceSeat } from "../../v2/shell/seatIntent";
import type { HerdrSeat } from "../workspace/herdr";
import { WAKE_OUTCOME_MS } from "../genesis/wakeRow";
import type { WakeProgress } from "../genesis/wakeProgress";
import type { AskQuestion } from "./streaming";
import { HANDOFF_COUNTDOWN_MS } from "./banner";

// SAFETY: React's act() reads this flag off globalThis; the cast adds the one key TS does not know
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function binding(pane = "surf1", sessionId = "s1") {
  return { project: "p", seat: "orchestrator", machine: "mac", pane, sessionId, worktree: "/projects/p" };
}

type Invoked = { cmd: string };
// The container holds handlers for BOTH payload shapes the chat listens to: chat-rows /
// chat-session-changed / orch-status arrive as JSON strings, wake-progress as a structured
// object. `unknown` is the honest payload type — the fires narrow it, never a cast.
type Handler = (ev: { payload: unknown }) => void;
type AskEventPayload = {
  project: string; session_id: string; tool_use_id: string | null; open: boolean;
  visible: boolean; questions: AskQuestion[];
};

/** A faithful in-memory ChatDeps: invoke answers the chat's commands, listen records handlers,
 *  orchestratorOf finds no pane, and the heavy children render nothing. */
function makeDeps(wakeProjects: string[] = []) {
  const invokes: Invoked[] = [];
  const handlers = new Map<string, Handler[]>();
  const deps: ChatDeps = {
    invoke: <T,>(cmd: string): Promise<T> => {
      invokes.push({ cmd });
      if (cmd === "wake_in_progress") {
        // SAFETY: Chat types this call Promise<string[]> — the projects holding a wake chain.
        return Promise.resolve(wakeProjects as T);
      }
      if (cmd === "orchestrator_chat") {
        // SAFETY: Chat types this call Promise<string> and parses the JSON; the envelope is exactly
        // the Backfill shape (empty turns, cursor 0), so the parse yields an empty thread.
        return Promise.resolve(JSON.stringify([[], [], 0,
          { model: "", version: "", branch: "", context: { tokens: null, window: 0, frac: null } }, []]) as T);
      }
      if (cmd === "chat_watch") {
        // SAFETY: Chat types this call Promise<ChatWatchResult> — the row count the watcher
        // started at, plus the generation token #6113 added for chat_unwatch to echo back.
        return Promise.resolve({ current: 0, generation: 1, binding: binding() } as T);
      }
      if (cmd === "orchestrator_status") {
        // SAFETY: Chat types this call Promise<string> and treats the value as herdr's status text.
        return Promise.resolve("idle" as T);
      }
      // SAFETY: unknown commands resolve to null, matching the real seam's unhandled default.
      return Promise.resolve(null as T);
    },
    listen: <T,>(event: string, cb: (ev: { payload: T }) => void): Promise<() => void> => {
      // SAFETY: the handler is stored under the unknown-payload container (Handler, above) and
      // fired with exactly what listen delivered — the container erases nothing the fires need.
      const boxed = cb as Handler;
      handlers.set(event, [...(handlers.get(event) ?? []), boxed]);
      return Promise.resolve(() => {});
    },
    orchestratorOf: async () => {
      // SAFETY: the test mounts no herdr pane, so the seam reports no orchestrator surface (null) —
      // exactly what Chat treats as "not hosted".
      return null as HerdrSeat | null;
    },
    answerAtSession: async () => {},
    Composer: () => null,
    TerminalPane: () => null,
  };
  return { deps, invokes, handlers };
}

const META = { model: "", version: "", branch: "", context: { tokens: null, window: 0, frac: null } };

function rowsPayload(extra: Partial<{ project: string; sessionId: string; after: number; total: number; turn_ended: boolean; turns: unknown[] }> = {}): string {
  return JSON.stringify({
    project: "p", generation: 1, sessionId: "s1", after: 0, total: 0, turns: [], results: [], meta: META,
    ...extra,
  });
}

const flush = () => act(async () => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
});

describe("Chat status re-seed (#5993)", () => {
  let host: HTMLDivElement;
  let root: Root;
  let invokes: Invoked[];
  let handlers: Map<string, Handler[]>;

  const statusSeeds = () => invokes.filter(c => c.cmd === "orchestrator_status").length;
  const fire = (event: string, payload: string) =>
    act(async () => { for (const cb of handlers.get(event) ?? []) cb({ payload }); });

  const render = (extra: Partial<Parameters<typeof Chat>[0]> = {}) => {
    const d = makeDeps();
    invokes = d.invokes;
    handlers = d.handlers;
    act(() => { root.render(<Chat project="p" dock="right" onDock={() => {}} onClose={() => {}} deps={d.deps} {...extra} />); });
  };

  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it("re-seeds once on a turn_ended batch, and never without one", async () => {
    render();
    await flush();
    await flush();
    expect(handlers.has("chat-rows")).toBe(true);
    const baseline = statusSeeds(); // the mount seed

    // A batch WITHOUT turn_ended never re-seeds.
    await fire("chat-rows", rowsPayload({ after: 0, total: 1 }));
    await flush();
    expect(statusSeeds()).toBe(baseline);

    // The turn-ended batch re-seeds EXACTLY once.
    await fire("chat-rows", rowsPayload({ after: 1, total: 2, turn_ended: true }));
    await flush();
    expect(statusSeeds()).toBe(baseline + 1);

    // No polling loop behind the seed: silence stays silent.
    await new Promise(r => setTimeout(r, 50));
    expect(statusSeeds()).toBe(baseline + 1);
  });

  it("a turn_ended batch that misses the cursor still re-seeds the gate", async () => {
    render();
    await flush();
    await flush();
    const baseline = statusSeeds();
    // The rows resync heals the cursor; the gate must heal too, not only on in-order batches.
    await fire("chat-rows", rowsPayload({ after: 999, total: 1000, turn_ended: true }));
    await flush();
    expect(statusSeeds()).toBe(baseline + 1);
  });

  it("re-seeds once per chat-session-changed event", async () => {
    render();
    await flush();
    await flush();
    expect(handlers.has("chat-session-changed")).toBe(true);
    const baseline = statusSeeds();
    await fire("chat-session-changed", JSON.stringify({ project: "p", generation: 1, sessionId: "s1" }));
    await flush();
    expect(statusSeeds()).toBe(baseline + 1);
  });

  it("preserves prior rows but ignores an outstanding predecessor snapshot on the same pane", async () => {
    const d = makeDeps();
    handlers = d.handlers;
    let generation = 1;
    let finishOld: (raw: string) => void = () => {};
    const reads: InvokeArgs[] = [];
    const hostPane = async () => ({ project: "p", agent: "orchestrator", surface: "surf1", kind: "orch" });
    const deps: ChatDeps = {
      ...d.deps,
      orchestratorOf: hostPane,
      Composer: ({ target }) => <output>{target}</output>,
      invoke: async <T,>(cmd: string, args?: InvokeArgs) => {
        if (cmd === "chat_watch") {
          // SAFETY: the fixture returns the ChatWatchResult for this subscription.
          return { generation, current: 0, binding: binding("surf1", `s${generation}`) } as T;
        }
        if (cmd === "orchestrator_chat") {
          reads.push(args ?? {});
          if (generation === 1) {
            // SAFETY: the predecessor read resolves to a serialized Backfill.
            return new Promise<string>(resolve => { finishOld = resolve; }) as Promise<T>;
          }
        }
        return d.deps.invoke<T>(cmd, args);
      },
    };
    const turn = (text: string) => ({ role: "assistant", blocks: [{ kind: "text", text }] });
    const push = async (generation: number, sessionId: string, text: string) => {
      const payload = { project: "p", generation, sessionId, after: 0, total: 1, turns: [turn(text)], results: [], meta: META };
      await act(async () => { for (const cb of handlers.get("chat-rows") ?? []) cb({ payload }); });
    };
    await act(async () => root.render(<Chat project="p" dock="pane" onDock={() => {}} onClose={() => {}} deps={deps} />));
    expect(host.querySelector("output")?.textContent).toBe("chat:1");
    await push(1, "s1", "predecessor");
    expect(host.textContent).toContain("predecessor");
    generation = 2;
    const retired = JSON.stringify({ project: "p", generation: 1, sessionId: "s1" });
    await fire("chat-session-changed", retired);
    expect(host.querySelector("output")?.textContent).toBe("chat:2");
    expect(reads[1]).toMatchObject({ project: "p", after: 0, generation: 2, sessionId: "s2" });
    await fire("chat-session-changed", retired);
    await push(1, "s2", "late generation");
    await push(2, "s1", "late session");
    await act(async () => finishOld(JSON.stringify([[turn("late snapshot")], [], 1, META, []])));
    await push(2, "s2", "successor");
    expect(host.textContent).toContain("successor");
    expect(host.textContent?.match(/predecessor/g)).toHaveLength(1);
    expect(host.textContent).not.toMatch(/late generation|late session|late snapshot/);
    expect(reads).toHaveLength(2);
  });

  it("keeps a hosted pane read-only without an exact binding", async () => {
    const d = makeDeps();
    const deps: ChatDeps = {
      ...d.deps,
      orchestratorOf: async () => ({ project: "p", agent: "orchestrator", surface: "surf1", kind: "orch" }),
      Composer: ({ target, live }) => <output>{target ?? "disabled"} {String(live)}</output>,
      invoke: async <T,>(cmd: string, args?: InvokeArgs) => {
        if (cmd === "chat_watch") {
          // SAFETY: this deliberately simulates a watch without a verified live binding.
          return { current: 0, generation: 1, binding: null } as T;
        }
        return d.deps.invoke<T>(cmd, args);
      },
    };
    await act(async () => root.render(<Chat project="p" dock="pane" onDock={() => {}} onClose={() => {}} deps={deps} />));
    expect(host.querySelector("output")?.textContent).toBe("disabled false");
    expect(d.invokes.some(call => call.cmd === "orchestrator_chat")).toBe(false);
  });

  it("a history view never re-seeds — its status stays 'ended'", async () => {
    render({ sessionId: "hist-1" });
    await flush();
    await flush();
    expect(handlers.has("chat-rows")).toBe(true);
    const baseline = statusSeeds(); // 0: history returns before the mount seed
    await fire("chat-rows", rowsPayload({ sessionId: "hist-1", after: 0, total: 1, turn_ended: true }));
    await flush();
    expect(statusSeeds()).toBe(baseline);
  });
});

// #6201 — the header's read on the wake chain: "kickoff pending" during the idle gate (the
// session's own startup makes the ticker read "working", which is exactly how example-project-a's 88s
// silent gate read as idle-with-nothing-to-do), then the outcome for the same few seconds the
// sidebar row gives it. The chain events and the mount mark arrive through the deps seam.
describe("Chat wake chain note (#6201)", () => {
  let host: HTMLDivElement;
  let root: Root;
  let invokes: Invoked[];
  let handlers: Map<string, Handler[]>;

  // The emitter delivers an OBJECT; the harness parses the JSON it is handed so the listener sees
  // the wire shape, not a string (#6094: every live frame failed to parse while string tests passed).
  const fireJson = (event: string, payload: string) =>
    act(async () => {
      // SAFETY: the harness hands the listener exactly what the emitter would, the parsed object.
      const wire = JSON.parse(payload) as unknown;
      for (const cb of handlers.get(event) ?? []) cb({ payload: wire });
    });

  const fireProgress = (payload: WakeProgress) =>
    act(async () => {
      // The Handler container's payload is unknown — the structured wake object rides in
      // directly, no cast.
      for (const cb of handlers.get("wake-progress") ?? []) cb({ payload });
    });

  const render = (wakeProjects: string[] = []) => {
    const d = makeDeps(wakeProjects);
    invokes = d.invokes;
    handlers = d.handlers;
    act(() => { root.render(<Chat project="p" dock="right" onDock={() => {}} onClose={() => {}} deps={d.deps} />); });
  };

  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it.each(["classic", "v2"] as const)("shows startup trust in %s Chat before a transcript exists", async variant => {
    const d = makeDeps(["p"]);
    handlers = d.handlers;
    act(() => root.render(<Chat project="p" dock="right" variant={variant} onDock={() => {}} onClose={() => {}} deps={d.deps} />));
    await flush();
    await fireJson("startup-trust", JSON.stringify({ project: "p", prompt: { project: "p", id: 7, folder: "/home/example/project" } }));
    expect(host.querySelector('[aria-label="Folder trust"]')?.textContent).toContain("/home/example/project");
    const trust = [...host.querySelectorAll("button")].find(b => b.textContent === "Trust this folder");
    const deny = [...host.querySelectorAll("button")].find(b => b.textContent === "Don't trust");
    expect(trust).toBeDefined();
    expect(deny).toBeDefined();
    expect(d.invokes.some(c => c.cmd === "startup_trust_answer")).toBe(false);
    await act(async () => deny?.click());
    expect(d.invokes.filter(c => c.cmd === "startup_trust_answer")).toHaveLength(1);
    await fireJson("startup-trust", JSON.stringify({ project: "p", prompt: null }));
    await fireProgress({ project: "p", phase: "kickoff_landed", detail: "Folder not trusted. Orchestrator start cancelled." });
    await fireProgress({ project: "p", phase: "ended", detail: null });
    if (variant === "classic") expect(host.textContent).toContain("Folder not trusted. Orchestrator start cancelled.");
  });

  it("a window opened mid-wake reads 'kickoff pending' from the mount mark, and a quiet machine shows no note", async () => {
    render(["p"]);
    await flush();
    expect(handlers.has("wake-progress")).toBe(true);
    expect(invokes.some(c => c.cmd === "wake_in_progress")).toBe(true);
    expect(host.textContent).toContain("kickoff pending — waiting for idle");

    // The mount mark re-read on a project switch: no wake in flight, no note, no dead chrome.
    render([]);
    await flush();
    expect(host.textContent).not.toContain("kickoff pending");
  });

  it("the pending note replaces the session's startup ticker, and the outcome shows for the few seconds then fades", async () => {
    vi.useFakeTimers();
    try {
      render();
      await flush();
      // The exact lie example-project-a told: the session's own startup reads "working" in the ticker.
      await fireJson("orch-status", JSON.stringify({ project: "p", generation: 1, status: "working" }));
      await flush();
      expect(host.textContent).toContain("working");

      // The gate opens: the wake's truth outranks the startup ticker.
      await fireProgress({ project: "p", phase: "waiting_idle", detail: null });
      await flush();
      expect(host.textContent).toContain("kickoff pending — waiting for idle");
      expect(host.textContent).not.toContain("working");

      // Landed: the outcome in Rust's own words, then gone after WAKE_OUTCOME_MS — the ticker's
      // silence returns (nothing replaces it: idle shows no line, absence IS the idle state).
      await fireProgress({ project: "p", phase: "kickoff_landed", detail: "prompt delivered — successor is recapping" });
      await flush();
      expect(host.textContent).toContain("prompt delivered — successor is recapping");
      await act(async () => { vi.advanceTimersByTime(WAKE_OUTCOME_MS + 1); });
      expect(host.textContent).not.toContain("prompt delivered");
      expect(host.textContent).not.toContain("kickoff pending");
    } finally {
      vi.useRealTimers();
    }
  });

  it("another project's chain never shows here; ended clears the note", async () => {
    render();
    await flush();
    await fireProgress({ project: "other", phase: "waiting_idle", detail: null });
    await flush();
    expect(host.textContent).not.toContain("kickoff pending");

    await fireProgress({ project: "p", phase: "waiting_idle", detail: null });
    await flush();
    expect(host.textContent).toContain("kickoff pending — waiting for idle");

    await fireProgress({ project: "p", phase: "ended", detail: null });
    await flush();
    expect(host.textContent).not.toContain("kickoff pending");
  });
});

const askBlock = {
  kind: "tool", text: "Ship it?", tool: "AskUserQuestion", tool_id: "ask1",
  ask: [{
    header: "Ship", question: "Ship it?", multiSelect: false,
    options: [{ label: "Yes", description: "" }, { label: "No", description: "" }],
  }],
};
const askTurn = { role: "assistant", blocks: [askBlock] };

/** A live pane (orchestratorOf resolves a surface) with one blocked AskUserQuestion already in
 *  the backfilled transcript — the render() every test using it starts from. */
function makeBlockedDeps() {
  const answered: Parameters<ChatDeps["answerAtSession"]>[0][] = [];
  const handlers = new Map<string, Handler[]>();
  const deps: ChatDeps = {
    // The real backend answers `after` — a second fetch past line 0 gets nothing new, never
    // the same turn again. A mock that ignored `after` doubled the ask (2 tool blocks batched
    // into one collapsed "2 tools" row) the instant `target` resolved and re-ran the effect.
    invoke: <T,>(cmd: string, args?: InvokeArgs): Promise<T> => {
      if (cmd === "orchestrator_chat") {
        // SAFETY: Chat always calls orchestrator_chat with a plain `{ after: number }` object —
        // never the array/buffer arms of InvokeArgs — so this narrow read is exactly what
        // arrives here.
        const after = (args as { after: number } | undefined)?.after ?? 0;
        const backfill = after === 0 ? [[askTurn], [], 1, META, []] : [[], [], after, META, []];
        // SAFETY: Chat types this call Promise<string> and parses the JSON; the envelope is
        // exactly the Backfill shape this test built above.
        return Promise.resolve(JSON.stringify(backfill) as T);
      }
      if (cmd === "chat_watch") {
        // SAFETY: Chat types this call Promise<ChatWatchResult> — current=1 matches the one
        // turn the backfill above already seeded, so the post-mount watch never re-fetches it.
        return Promise.resolve({ current: 1, generation: 1, binding: binding("surf1", "ask-session") } as T);
      }
      if (cmd === "orchestrator_status") {
        // SAFETY: Chat types this call Promise<string> and treats the value as herdr's status
        // text; "blocked" is the one status that surfaces the open ask under test.
        return Promise.resolve("blocked" as T);
      }
      if (cmd === "ask_target") {
        // SAFETY: Chat requests ask_target as string|null; this fixture hosts the ask session.
        return Promise.resolve("surf1" as T);
      }
      if (cmd === "ask_watch") {
        queueMicrotask(() => {
          const payload = {
            project: "p", session_id: "ask-session", tool_use_id: "ask1", open: true,
            questions: askBlock.ask, visible: true, ts: 91,
          };
          for (const cb of handlers.get("orch-ask") ?? []) cb({ payload });
        });
        // SAFETY: Chat ignores ask_watch's resolved value; the queued event is the result.
        return Promise.resolve(null as T);
      }
      // SAFETY: unknown commands resolve to null, matching the real seam's unhandled default.
      return Promise.resolve(null as T);
    },
    listen: <T,>(event: string, cb: (ev: { payload: T }) => void): Promise<() => void> => {
      // SAFETY: the fake stores the callback unchanged and fires it with its event's own payload.
      handlers.set(event, [...(handlers.get(event) ?? []), cb as Handler]);
      return Promise.resolve(() => {});
    },
    orchestratorOf: async () => ({ project: "p", agent: "orch", surface: "surf1", kind: "orch" }),
    answerAtSession: async request => { answered.push(request); },
    Composer: () => null,
    TerminalPane: () => null,
  };
  return { deps, answered };
}

// #6094 — the question card: a blocked AskUserQuestion tool_use renders as something the
// operator can answer from Chat, a click writes the picker's real keystrokes into the live pane
// (never a claim of its own), and the card only flips to answered once the transcript's own
// tool_result lands for that call.
describe("orch-status as the Rust emitter sends it (#6094)", () => {
  // The emitter hands the listener an OBJECT; the older tests only ever sent JSON strings, so the
  // live path threw "Unexpected identifier object" on every real frame and the status never moved.
  it("an object payload commits the status instead of failing to parse", async () => {
    const host = document.createElement("div"); document.body.appendChild(host);
    const root = createRoot(host);
    const handlers = new Map<string, Handler[]>();
    const logged: string[] = [];
    const deps: ChatDeps = {
      invoke: <T,>(cmd: string, args?: InvokeArgs): Promise<T> => {
        if (cmd === "app_log") {
          // SAFETY: Chat calls app_log with a plain { line } object; the test only records the line.
          const a = args as { line?: unknown } | undefined;
          logged.push(String(a?.line ?? ""));
          // SAFETY: app_log resolves to nothing Chat reads.
          return Promise.resolve(null as T);
        }
        if (cmd === "orchestrator_chat") {
          // SAFETY: Chat types orchestrator_chat as Promise<string> and parses the JSON envelope.
          return Promise.resolve(JSON.stringify([[], [], 0, META, []]) as T);
        }
        if (cmd === "chat_watch") {
          // SAFETY: Chat types chat_watch as Promise<ChatWatchResult>.
          return Promise.resolve({ current: 0, generation: 1, binding: binding() } as T);
        }
        if (cmd === "orchestrator_status") {
          // SAFETY: Chat types orchestrator_status as Promise<string>.
          return Promise.resolve("working" as T);
        }
        // SAFETY: unknown commands resolve to null, matching the real seam's unhandled default.
        return Promise.resolve(null as T);
      },
      listen: <T,>(event: string, cb: (ev: { payload: T }) => void): Promise<() => void> => {
        // SAFETY: the handler is stored under the unknown-payload container and fired with exactly
        // what listen delivered, the same way the harness above does.
        handlers.set(event, [...(handlers.get(event) ?? []), cb as Handler]);
        return Promise.resolve(() => {});
      },
      orchestratorOf: async () => ({ project: "p", agent: "orch", surface: "surf1", kind: "orch" }),
      answerAtSession: async () => {},
      Composer: () => null,
      TerminalPane: () => null,
    };
    act(() => { root.render(<Chat project="p" dock="right" onDock={() => {}} onClose={() => {}} deps={deps} />); });
    await flush(); await flush();
    expect(host.textContent).toContain("working");
    await act(async () => { for (const cb of handlers.get("orch-status") ?? []) cb({ payload: { project: "p", generation: 1, status: "blocked" } }); });
    await flush(); await flush();
    expect(logged.some(l => l.includes("FAILED to parse"))).toBe(false);
    expect(host.textContent).not.toContain("working");
    act(() => { root.unmount(); });
  });
});

describe("AskCard question card (#6094)", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it("renders the open question as buttons, not a collapsed tool row", async () => {
    const { deps } = makeBlockedDeps();
    act(() => { root.render(<Chat project="p" dock="right" onDock={() => {}} onClose={() => {}} deps={deps} />); });
    await flush();
    await flush();
    expect(host.textContent).toContain("Ship it?");
    const buttons = [...host.querySelectorAll("button")].map(b => b.textContent ?? "");
    expect(buttons.some(t => t.includes("Yes"))).toBe(true);
    expect(buttons.some(t => t.includes("No"))).toBe(true);
  });

  it("picking an option sends the offer and selection for Rust to verify and map", async () => {
    const { deps, answered } = makeBlockedDeps();
    act(() => { root.render(<Chat project="p" dock="right" onDock={() => {}} onClose={() => {}} deps={deps} />); });
    await flush();
    await flush();
    const noButton = [...host.querySelectorAll("button")].find(b => (b.textContent ?? "").includes("No"))!;
    await act(async () => { noButton.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    await flush();
    expect(answered).toEqual([{
      generation: 1, project: "p", sessionId: "ask-session", toolId: "ask1", ts: 91,
      questions: askBlock.ask, answers: [{ picks: [1], other: null }],
    }]);
  });

  it("stays a question card (not answered) until the transcript's own tool_result lands", async () => {
    const { deps } = makeBlockedDeps();
    act(() => { root.render(<Chat project="p" dock="right" onDock={() => {}} onClose={() => {}} deps={deps} />); });
    await flush();
    await flush();
    expect(host.textContent).not.toContain("answered");
    expect(host.textContent).toContain("Yes");
  });
});

describe("orch-ask is the pending-card source (#6533)", () => {
  it("opens from the event alone, routes by session, closes, and settles from tool_result", async () => {
    const host = document.createElement("div"); document.body.appendChild(host);
    const root = createRoot(host);
    const handlers = new Map<string, Handler[]>();
    const answers: Parameters<ChatDeps["answerAtSession"]>[0][] = [];
    const traces: string[] = [];
    const commands: string[] = [];
    let answered = false;
    let answerTarget: string | null = "w2:p8";
    const deps: ChatDeps = {
      invoke: <T,>(cmd: string, args?: InvokeArgs): Promise<T> => {
        commands.push(cmd);
        if (cmd === "app_log") {
          // SAFETY: Chat sends app_log the documented object containing a string line.
          const fields = args as { line?: unknown } | undefined;
          traces.push(String(fields?.line ?? ""));
        }
        if (cmd === "orchestrator_chat") {
          const backfill = answered
            ? [[askTurn], [{ tool_id: "ask1", ok: true, preview: "No" }], 1, META, []]
            : [[], [], 0, META, []];
          // SAFETY: Chat requests orchestrator_chat as a JSON string; this is its Backfill shape.
          return Promise.resolve(JSON.stringify(backfill) as T);
        }
        if (cmd === "chat_watch") {
          // SAFETY: Chat assigns this command the exact ChatWatchResult type returned here.
          return Promise.resolve({ current: 0, generation: 1, binding: binding("w2:p8", "drill-session") } as T);
        }
        if (cmd === "orchestrator_status") {
          // SAFETY: orchestrator_status is requested as a status string.
          return Promise.resolve("idle" as T);
        }
        if (cmd === "ask_target") {
          // SAFETY: ask_target is requested as string|null; the drill session lives in w2:p8.
          return Promise.resolve(answerTarget as T);
        }
        // SAFETY: Chat ignores every other command's resolved value in this fixture.
        return Promise.resolve(null as T);
      },
      listen: <T,>(event: string, cb: (ev: { payload: T }) => void): Promise<() => void> => {
        // SAFETY: the fake stores the callback unchanged and fires it with its event's payload.
        handlers.set(event, [...(handlers.get(event) ?? []), cb as Handler]);
        return Promise.resolve(() => {});
      },
      orchestratorOf: async () => ({ project: "p", agent: "orch", surface: "w2:p8", kind: "orch" }),
      answerAtSession: async request => { answers.push(request); },
      Composer: () => null,
      TerminalPane: () => null,
    };
    const ask = {
      project: "p", session_id: "drill-session", tool_use_id: "ask1", open: true, visible: false,
      questions: askBlock.ask,
    };
    const nullIdAsk = { ...ask, tool_use_id: null };
    const fire = async (event: string, payload: string | AskEventPayload) => {
      await act(async () => { for (const cb of handlers.get(event) ?? []) cb({ payload }); });
      await flush();
    };

    act(() => { root.render(<Chat project="p" dock="right" onDock={() => {}} onClose={() => {}} deps={deps} />); });
    await flush(); await flush();
    expect(commands.indexOf("ask_watch")).toBeLessThan(commands.indexOf("orchestrator_chat"));
    expect(commands.indexOf("ask_watch")).toBeLessThan(commands.indexOf("chat_watch"));
    await fire("orch-ask", nullIdAsk);
    expect(host.textContent).toContain("Ship it?");
    expect(traces.some(line => line.includes("ask event in webview session=drill-session"))).toBe(true);
    expect(traces.some(line => line.includes("ask card mounted session=drill-session"))).toBe(true);
    let no = [...host.querySelectorAll("button")].find(button => button.textContent?.includes("No"));
    expect(no?.disabled).toBe(true);
    await fire("orch-ask", { ...nullIdAsk, visible: true });
    no = [...host.querySelectorAll("button")].find(button => button.textContent?.includes("No"));
    expect(no?.disabled).toBe(false);
    expect(traces.some(line => line.includes("ask visible session=drill-session via=permission-request"))).toBe(true);
    await act(async () => { no?.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    await flush();
    expect(answers).toEqual([expect.objectContaining({
      sessionId: "drill-session", toolId: null, questions: askBlock.ask, answers: [{ picks: [1], other: null }],
    })]);

    await fire("orch-ask", { ...nullIdAsk, open: false });
    expect(host.querySelector('[data-testid="ask-card"]')).toBeNull();

    answerTarget = null;
    await fire("orch-ask", { ...ask, tool_use_id: "ask2" });
    expect(host.textContent).toContain("answer it in its terminal");
    await fire("orch-ask", { ...ask, tool_use_id: "ask2", open: false });
    answerTarget = "w2:p8";

    const fallbackAsk = { ...ask, tool_use_id: "ask3", visible: false };
    await fire("orch-ask", fallbackAsk);
    let fallbackNo = [...host.querySelectorAll("button")].find(button => button.textContent?.includes("No"));
    expect(fallbackNo?.disabled).toBe(true);
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 1_550)); });
    await flush();
    fallbackNo = [...host.querySelectorAll("button")].find(button => button.textContent?.includes("No"));
    expect(fallbackNo?.disabled).toBe(false);
    expect(traces.some(line => line.includes("ask visible session=drill-session via=fallback"))).toBe(true);
    await fire("orch-ask", { ...fallbackAsk, open: false });

    await fire("orch-ask", nullIdAsk);
    answered = true;
    await fire("chat-session-changed", JSON.stringify({ project: "p", generation: 1, sessionId: "drill-session" }));
    expect(host.querySelectorAll('[data-testid="ask-card"]')).toHaveLength(1);
    expect(host.textContent).toContain("answered");
    await fire("orch-ask", nullIdAsk);
    expect(host.querySelectorAll('[data-testid="ask-card"]')).toHaveLength(1);

    act(() => root.unmount());
    host.remove();
  });
});

// #5993: an open AskUserQuestion carries its options in the tool_use block, not prose, so a
// text-only extractor produces zero chips for it. Asserts the suggestion row shows those
// options too, and a chip click answers via pane keystrokes, same as the card's own button,
// never a composer send.
describe("suggestion chips from an open AskUserQuestion (#5993)", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it("shows a chip per option above the composer for a real blocked-ask transcript", async () => {
    const { deps } = makeBlockedDeps();
    act(() => { root.render(<Chat project="p" dock="right" onDock={() => {}} onClose={() => {}} deps={deps} />); });
    await flush();
    await flush();
    const chips = host.querySelector('[data-testid="suggestion-chips"]');
    expect(chips).not.toBeNull();
    const chipLabels = [...chips!.querySelectorAll("button")].map(b => b.textContent ?? "");
    expect(chipLabels).toContain("Yes");
    expect(chipLabels).toContain("No");
  });

  it("clicking a chip answers via keystrokes into the live pane, not a composer send", async () => {
    const { deps, answered } = makeBlockedDeps();
    act(() => { root.render(<Chat project="p" dock="right" onDock={() => {}} onClose={() => {}} deps={deps} />); });
    await flush();
    await flush();
    const chips = host.querySelector('[data-testid="suggestion-chips"]')!;
    const noChip = [...chips.querySelectorAll("button")].find(b => (b.textContent ?? "") === "No")!;
    await act(async () => { noChip.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    await flush();
    expect(answered).toEqual([{
      generation: 1, project: "p", sessionId: "ask-session", toolId: "ask1", ts: 91,
      questions: askBlock.ask, answers: [{ picks: [1], other: null }],
    }]);
  });
});

// #6094: Claude Code writes one JSONL row per content block (thinking and tool_use separate,
// sharing a message id), and decode_chat_lines (lib.rs) turns each row into its own Turn, so
// a real backfill is several consecutive single-block turns, never one turn with several
// blocks. This fixture is decoded from a real transcript to match that shape, unlike askTurn.
const REAL_ASK_TURNS = [
  { role: "user", blocks: [{ kind: "text", text: "check", tool: null, tool_id: null }] },
  {
    role: "assistant",
    blocks: [{
      kind: "tool",
      text: "cd /Users/test/development/trantor; date '+now %H:%M' ...",
      tool: "Bash",
      tool_id: "toolu_01DuwZ2wGQ6Lx65R5PfKVVZw",
    }],
  },
  {
    role: "assistant",
    blocks: [{
      kind: "thinking",
      text: "Version 0.3.142 is confirmed running. This test covers two behaviors at once: the question should appear as a card in Chat, and since it's the end of my turn, chips should also show above the composer — feel free to click either.",
      tool: null,
      tool_id: null,
    }],
  },
  {
    role: "assistant",
    blocks: [{
      kind: "tool",
      text: "On 0.3.142, did the card click (or a chip) answer this question?",
      tool: "AskUserQuestion",
      tool_id: "toolu_015iF3HWfSUDymVCyin3jdjG",
      ask: [{
        header: "Drill",
        question: "On 0.3.142, did the card click (or a chip) answer this question?",
        multiSelect: false,
        options: [
          { label: "Yes, it answered", description: "Clicking an option on the card or a chip moved the terminal menu and answered" },
          { label: "No, nothing happened", description: "The card or chips showed but clicking did nothing" },
          { label: "No card or chips", description: "The question did not render as a card, or no chips appeared" },
        ],
      }],
    }],
  },
];
const REAL_ASK_RESULTS = [{
  tool_id: "toolu_01DuwZ2wGQ6Lx65R5PfKVVZw", ok: true,
  preview: "now 17:26\nVALID\ninstalled: 0.3.142\nrunning pid 3570",
}];
const REAL_ASK_META = {
  model: "claude-fable-5-1", version: "2.1.257", branch: "main",
  context: { tokens: 712270, window: 1000000, frac: 0.71227 },
};

function makeRealTranscriptDeps() {
  const answered: Parameters<ChatDeps["answerAtSession"]>[0][] = [];
  const traced: string[] = [];
  const deps: ChatDeps = {
    invoke: <T,>(cmd: string, args?: InvokeArgs): Promise<T> => {
      if (cmd === "app_log") {
        // SAFETY: Chat/herdr trace calls always pass { line: string }.
        traced.push((args as { line: string } | undefined)?.line ?? "");
        // SAFETY: Chat types app_log's return as void; the seam ignores whatever comes back.
        return Promise.resolve(undefined as T);
      }
      if (cmd === "orchestrator_chat") {
        // SAFETY: Chat always calls orchestrator_chat with a plain `{ after: number }` object.
        const after = (args as { after: number } | undefined)?.after ?? 0;
        const backfill = after === 0
          ? [REAL_ASK_TURNS, REAL_ASK_RESULTS, 33, REAL_ASK_META, ["check"]]
          : [[], [], after, REAL_ASK_META, []];
        // SAFETY: Chat types this call Promise<string> and parses the JSON; the envelope is
        // exactly the Backfill shape this test built above.
        return Promise.resolve(JSON.stringify(backfill) as T);
      }
      if (cmd === "chat_watch") {
        // SAFETY: Chat types this call Promise<ChatWatchResult>; current=33 matches the fixture's
        // own total, so the post-mount watch never re-fetches what the backfill already seeded.
        return Promise.resolve({ current: 33, generation: 1, binding: binding() } as T);
      }
      if (cmd === "orchestrator_status") {
        // SAFETY: Chat types this call Promise<string>; "blocked" is the one status that surfaces
        // the open ask under test.
        return Promise.resolve("blocked" as T);
      }
      // SAFETY: unknown commands resolve to null, matching the real seam's unhandled default.
      return Promise.resolve(null as T);
    },
    listen: () => Promise.resolve(() => {}),
    orchestratorOf: async () => ({ project: "p", agent: "orch", surface: "surf1", kind: "orch" }),
    answerAtSession: async request => { answered.push(request); },
    Composer: () => null,
    TerminalPane: () => null,
  };
  return { deps, answered, traced };
}

describe("the transcript is history, not the pending-ask source (#6533)", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it("does not open a card from a result-less transcript tool_use", async () => {
    const { deps } = makeRealTranscriptDeps();
    act(() => { root.render(<Chat project="p" dock="right" onDock={() => {}} onClose={() => {}} deps={deps} />); });
    await flush();
    await flush();
    expect(host.querySelector('[data-testid="ask-card"]')).toBeNull();
    expect(host.textContent).not.toContain("On 0.3.142, did the card click");
  });

  it("does not derive pending chips from the transcript", async () => {
    const { deps } = makeRealTranscriptDeps();
    act(() => { root.render(<Chat project="p" dock="right" onDock={() => {}} onClose={() => {}} deps={deps} />); });
    await flush();
    await flush();
    const chips = host.querySelector('[data-testid="suggestion-chips"]');
    expect(chips).toBeNull();
  });
});

// Same real-shape data delivered via the live push path: rows arrive over "chat-rows" push
// events in two batches, then an "orch-status" push flips to blocked, since transcript writes
// precede herdr's status flip. Catches a card that only works through initial backfill
// (applyBackfill) and not the push path (applyRows).
describe("real transcript regression via the PUSH path (chat-rows then orch-status)", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it("renders the ask card once its rows arrive via chat-rows, then status flips blocked via orch-status", async () => {
    const handlers = new Map<string, Handler[]>();
    const deps: ChatDeps = {
      invoke: <T,>(cmd: string): Promise<T> => {
        if (cmd === "orchestrator_chat") {
          // SAFETY: Chat types this call Promise<string> and parses the JSON; the envelope is an
          // empty Backfill — this test starts Chat idle and delivers the ask via chat-rows below.
          return Promise.resolve(JSON.stringify([[], [], 0, REAL_ASK_META, []]) as T);
        }
        if (cmd === "chat_watch") {
          // SAFETY: Chat types this call Promise<ChatWatchResult> — current=0 matches the empty
          // backfill above.
          return Promise.resolve({ current: 0, generation: 1, binding: binding() } as T);
        }
        if (cmd === "orchestrator_status") {
          // SAFETY: Chat types this call Promise<string>; the pane starts "working" — blocked
          // arrives later via the orch-status push under test.
          return Promise.resolve("working" as T);
        }
        if (cmd === "ask_target") {
          // SAFETY: Chat requests ask_target as string|null; this fixture hosts the ask session.
          return Promise.resolve("surf1" as T);
        }
        // SAFETY: unknown commands resolve to null, matching the real seam's unhandled default.
        return Promise.resolve(null as T);
      },
      listen: <T,>(event: string, cb: (ev: { payload: T }) => void): Promise<() => void> => {
        // SAFETY: the handler is stored under the unknown-payload container (Handler, above) and
        // fired with exactly what listen delivered — this test only fires "chat-rows" and
        // "orch-status", both string payloads.
        const boxed = cb as Handler;
        handlers.set(event, [...(handlers.get(event) ?? []), boxed]);
        return Promise.resolve(() => {});
      },
      orchestratorOf: async () => ({ project: "p", agent: "orch", surface: "surf1", kind: "orch" }),
      answerAtSession: async () => {},
      Composer: () => null,
      TerminalPane: () => null,
    };
    const fire = (event: string, payload: string | AskEventPayload) =>
      act(async () => { for (const cb of handlers.get(event) ?? []) cb({ payload }); });

    act(() => { root.render(<Chat project="p" dock="right" onDock={() => {}} onClose={() => {}} deps={deps} />); });
    await flush();
    await flush();
    expect(handlers.has("chat-rows")).toBe(true);

    // Batch 1: the Bash call + its thinking block land first.
    await fire("chat-rows", JSON.stringify({
      project: "p", generation: 1, sessionId: "s1", after: 0, total: 3,
      turns: [REAL_ASK_TURNS[1], REAL_ASK_TURNS[2]],
      results: REAL_ASK_RESULTS, meta: REAL_ASK_META, receiptTexts: [],
    }));
    await flush();

    // Batch 2: the AskUserQuestion tool_use itself.
    await fire("chat-rows", JSON.stringify({
      project: "p", generation: 1, sessionId: "s1", after: 3, total: 4,
      turns: [REAL_ASK_TURNS[3]],
      results: [], meta: REAL_ASK_META, receiptTexts: [],
    }));
    await flush();

    // herdr flips the pane to blocked once the tool_use lands.
    await fire("orch-status", JSON.stringify({ project: "p", generation: 1, status: "blocked" }));
    await flush();
    await flush();

    await fire("orch-ask", {
      project: "p", session_id: "s1", tool_use_id: "toolu_real_ask", open: true, visible: true,
      questions: "ask" in REAL_ASK_TURNS[3].blocks[0] ? REAL_ASK_TURNS[3].blocks[0].ask : [],
    });
    await flush();

    expect(host.textContent).toContain("On 0.3.142, did the card click");
    const buttons = [...host.querySelectorAll("button")].map(b => b.textContent ?? "");
    expect(buttons.some(t => t.includes("Yes, it answered"))).toBe(true);
    const chips = host.querySelector('[data-testid="suggestion-chips"]');
    expect(chips).not.toBeNull();
  });
});

// #6094 root cause: Chat's mount effect can fire sync() twice concurrently when target
// resolves from null to a real pane (#5495), both dispatched with the same stale after=0.
// If the second lands after the first moved the cursor, the "heal the cursor" branch bumps
// seen to the newer total and discards that batch's turns for good, not just once.
describe("concurrent backfill data loss (#6094 root cause, 2026-09-05)", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it("does not lose the ask when a second concurrent backfill resolves after the first", async () => {
    type Resolver = (raw: string) => void;
    // A missing row requests a second backfill while the first is open.
    const manual: Resolver[] = [];
    const { deps: events, handlers } = makeDeps();

    const deps: ChatDeps = {
      invoke: <T,>(cmd: string, args?: InvokeArgs): Promise<T> => {
        if (cmd === "orchestrator_chat") {
          // SAFETY: Chat always calls orchestrator_chat with a plain `{ after: number }` object.
          const after = (args as { after: number } | undefined)?.after ?? 0;
          if (manual.length < 1) {
            // SAFETY: Chat types this call Promise<string>; the manual resolver below always
            // hands it a JSON-stringified Backfill.
            return new Promise<string>(resolve => { manual.push(resolve); }) as Promise<T>;
          }
          // The recovery re-sync: answers from the real cursor (after=1, past "check"), carrying
          // everything from there through the ask.
          expect(after).toBe(1);
          const backfill = [REAL_ASK_TURNS.slice(1), REAL_ASK_RESULTS, 33, REAL_ASK_META, []];
          // SAFETY: Chat types this call Promise<string> and parses the JSON; the envelope is
          // exactly the Backfill shape built above.
          return Promise.resolve(JSON.stringify(backfill) as T);
        }
        if (cmd === "chat_watch") {
          // SAFETY: Chat types this call Promise<ChatWatchResult>; the exact generation value is
          // never asserted on, only that a watcher exists.
          return Promise.resolve({ current: 0, generation: 1, binding: binding() } as T);
        }
        if (cmd === "orchestrator_status") {
          // SAFETY: Chat types this call Promise<string>; "blocked" is the one status that
          // surfaces the open ask under test.
          return Promise.resolve("blocked" as T);
        }
        // SAFETY: unknown commands resolve to null, matching the real seam's unhandled default.
        return Promise.resolve(null as T);
      },
      listen: events.listen,
      orchestratorOf: async () => ({ project: "p", agent: "orch", surface: "surf1", kind: "orch" }),
      answerAtSession: async () => {},
      Composer: () => null,
      TerminalPane: () => null,
    };

    act(() => { root.render(<Chat project="p" dock="right" onDock={() => {}} onClose={() => {}} deps={deps} />); });
    await flush();
    await act(async () => {
      for (const cb of handlers.get("chat-rows") ?? []) cb({ payload: rowsPayload({ after: 1, total: 33 }) });
    });
    expect(manual.length).toBe(1);
    // The one held-open call resolves: a small backfill, no ask yet. Its OWN completion is what
    // fires the deferred catch-up (the gap's sync() call that the busy-guard put on
    // hold) — that catch-up's mocked answer (above) carries the ask, from the real cursor.
    act(() => { manual[0](JSON.stringify([[REAL_ASK_TURNS[0]], [], 1, REAL_ASK_META, ["check"]])); });
    await flush();
    await flush();

    expect(host.textContent).toContain("thinking");
    expect(host.querySelector('[data-testid="ask-card"]')).toBeNull();
  });
});

// #6094: cleanup used to read watchGenerationRef.current synchronously, which can still be
// undefined if generation 1's chat_watch has not resolved yet. That sent chat_unwatch a
// generation-less call, and chat_watchers_unwatch (lib.rs) treats that as unconditional
// remove, not "only if still generation 1", killing generation 2's real watcher too.
describe("chat_unwatch never sends a stale generation-less unwatch (#6094 real-path, 2026-09-05)", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it("waits for generation 1's own chat_watch answer before unwatching, instead of guessing null", async () => {
    type Invoked = { cmd: string; args: unknown };
    const invokes: Invoked[] = [];
    const watchResolvers: Array<(r: { current: number; generation: number }) => void> = [];
    const deps: ChatDeps = {
      invoke: <T,>(cmd: string, args?: InvokeArgs): Promise<T> => {
        invokes.push({ cmd, args });
        if (cmd === "chat_watch") {
          // SAFETY: Chat types this call Promise<ChatWatchResult>; the test controls resolution
          // order explicitly below via watchResolvers, typed to exactly that shape.
          return new Promise<{ current: number; generation: number }>(resolve => {
            watchResolvers.push(resolve);
          }) as Promise<T>;
        }
        if (cmd === "chat_unwatch") {
          // SAFETY: Chat types chat_unwatch's return as void.
          return Promise.resolve(undefined as T);
        }
        if (cmd === "orchestrator_chat") {
          // SAFETY: Chat types this call Promise<string> and parses the JSON; an empty Backfill
          // keeps this test focused on the watch/unwatch plumbing, not the transcript contents.
          return Promise.resolve(JSON.stringify([[], [], 0, REAL_ASK_META, []]) as T);
        }
        if (cmd === "orchestrator_status") {
          // SAFETY: Chat types this call Promise<string>; the exact status is irrelevant here.
          return Promise.resolve("working" as T);
        }
        // SAFETY: unknown commands resolve to null, matching the real seam's unhandled default.
        return Promise.resolve(null as T);
      },
      listen: () => Promise.resolve(() => {}),
      orchestratorOf: async () => ({ project: "p", agent: "orch", surface: "surf1", kind: "orch" }),
      answerAtSession: async () => {},
      Composer: () => null,
      TerminalPane: () => null,
    };

    act(() => { root.render(<Chat project="p" dock="right" onDock={() => {}} onClose={() => {}} deps={deps} />); });
    await flush();
    // A second mount begins before the first watch resolves.
    act(() => { root.render(<Chat key="second" project="p" dock="right" onDock={() => {}} onClose={() => {}} deps={deps} />); });
    await flush();
    await flush();

    expect(watchResolvers.length).toBe(2);
    // Cleanup must NOT have fired chat_unwatch yet — generation 1's own answer is still pending,
    // so there is nothing honest to send.
    expect(invokes.filter(i => i.cmd === "chat_unwatch")).toEqual([]);

    // NOW generation 1 answers. Cleanup was waiting on exactly this.
    act(() => { watchResolvers[0]({ current: 0, generation: 1 }); });
    await flush();
    await flush();

    const unwatches = invokes.filter(i => i.cmd === "chat_unwatch");
    expect(unwatches).toHaveLength(1);
    // The bug: this used to be `{ generation: null }` — a fallback that removes whatever watcher
    // is CURRENTLY live for the key, which by now is generation 2's, not generation 1's own.
    expect(unwatches[0].args).toMatchObject({ generation: 1 });
  });
});
// #6094: the orch-status listener's silent catch {} and silent "project didn't match"
// fall-through were indistinguishable from the event never arriving, leaving zero evidence
// when a push that mattered vanished. Every arrival must now trace itself, naming which
// outcome happened, never disappearing silently.
describe("orch-status listener traces every arrival, never silently (#6094, 2026-09-05)", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  function makeTracingDeps() {
    const handlers = new Map<string, Handler[]>();
    const appLogLines: string[] = [];
    const deps: ChatDeps = {
      invoke: <T,>(cmd: string, args?: InvokeArgs): Promise<T> => {
        if (cmd === "app_log") {
          // SAFETY: every app_log call in Chat.tsx passes a plain `{ line: string }` object.
          appLogLines.push((args as { line: string } | undefined)?.line ?? "");
          // SAFETY: this stub's only caller awaits void app_log calls, never reads the resolved value.
          return Promise.resolve(undefined as T);
        }
        if (cmd === "orchestrator_chat") {
          // SAFETY: T is inferred as `string` at every orchestrator_chat call site in Chat.tsx.
          return Promise.resolve(JSON.stringify([[], [], 0, REAL_ASK_META, []]) as T);
        }
        if (cmd === "chat_watch") {
          // SAFETY: T is inferred as `{ current: number; generation: number }` at chat_watch's call site.
          return Promise.resolve({ current: 0, generation: 1, binding: binding() } as T);
        }
        if (cmd === "orchestrator_status") {
          // SAFETY: T is inferred as `string` at orchestrator_status's call site.
          return Promise.resolve("working" as T);
        }
        // SAFETY: every other command Chat.tsx invokes ignores its resolved value (fire-and-forget).
        return Promise.resolve(null as T);
      },
      listen: <T,>(event: string, cb: (ev: { payload: T }) => void): Promise<() => void> => {
        // SAFETY: this fake listener only ever forwards the payload untouched to the caller's own
        // typed callback — the cast just widens it to the shared Handler bag's storage type.
        const boxed = cb as Handler;
        handlers.set(event, [...(handlers.get(event) ?? []), boxed]);
        return Promise.resolve(() => {});
      },
      orchestratorOf: async () => ({ project: "p", agent: "orch", surface: "surf1", kind: "orch" }),
      answerAtSession: async () => {},
      Composer: () => null,
      TerminalPane: () => null,
    };
    return { deps, handlers, appLogLines };
  }

  it("traces a project mismatch instead of silently dropping it", async () => {
    const { deps, handlers, appLogLines } = makeTracingDeps();
    act(() => { root.render(<Chat project="p" dock="right" onDock={() => {}} onClose={() => {}} deps={deps} />); });
    await flush();

    await act(async () => {
      for (const cb of handlers.get("orch-status") ?? []) {
        cb({ payload: JSON.stringify({ project: "some-other-project", status: "blocked" }) });
      }
      await Promise.resolve();
    });

    expect(appLogLines.some(l => l.includes("did not match") && l.includes("some-other-project"))).toBe(true);
  });

  it("traces a parse failure instead of silently swallowing it", async () => {
    const { deps, handlers, appLogLines } = makeTracingDeps();
    act(() => { root.render(<Chat project="p" dock="right" onDock={() => {}} onClose={() => {}} deps={deps} />); });
    await flush();

    await act(async () => {
      for (const cb of handlers.get("orch-status") ?? []) cb({ payload: "not valid json" });
      await Promise.resolve();
    });

    expect(appLogLines.some(l => l.includes("FAILED to parse") && l.includes("not valid json"))).toBe(true);
  });

  it("still commits a genuine match — tracing never blocks the real path", async () => {
    const { deps, handlers, appLogLines } = makeTracingDeps();
    act(() => { root.render(<Chat project="p" dock="right" onDock={() => {}} onClose={() => {}} deps={deps} />); });
    await flush();

    await act(async () => {
      for (const cb of handlers.get("orch-status") ?? []) {
        cb({ payload: JSON.stringify({ project: "p", generation: 1, status: "blocked" }) });
      }
      await Promise.resolve();
    });

    expect(appLogLines.some(l => l.includes("chat status p: push=blocked"))).toBe(true);
    expect(appLogLines.some(l => l.includes("did not match") || l.includes("FAILED to parse"))).toBe(false);
  });
});
// #6094: batch() groups consecutive kind:"tool" blocks into one array, and ToolRun collapses
// any array longer than 1 behind a closed-by-default "N tools" toggle. A tool call directly
// followed by an AskUserQuestion, with no thinking or text between, batches into one array
// of length 2, hiding the ask behind that collapsed toggle until someone opens it.
const ADJACENT_ASK_TURNS = [
  { role: "user" as const, blocks: [{ kind: "text" as const, text: "check", tool: undefined, tool_id: undefined }] },
  {
    role: "assistant" as const,
    blocks: [
      { kind: "tool" as const, text: "git status", tool: "Bash", tool_id: "toolu_bash1" },
      {
        kind: "tool" as const,
        text: "Push now?",
        tool: "AskUserQuestion",
        tool_id: "toolu_ask1",
        ask: [{
          header: "Drill", question: "Push now?", multiSelect: false,
          options: [{ label: "Yes", description: "" }, { label: "No", description: "" }],
        }],
      },
    ],
  },
];
const ADJACENT_ASK_RESULTS = [
  { tool_id: "toolu_bash1", ok: true, preview: "nothing to commit" },
  { tool_id: "toolu_ask1", ok: true, preview: "Yes" },
];

describe("an ask adjacent to another tool call in the same turn (#6094, 2026-09-05)", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it("still renders an answered historical ask, not a collapsed \"2 tools\" toggle", async () => {
    const deps: ChatDeps = {
      invoke: <T,>(cmd: string): Promise<T> => {
        if (cmd === "orchestrator_chat") {
          // SAFETY: T is inferred as `string` at orchestrator_chat's call site; this envelope is
          // the Backfill shape [turns, results, total, meta, receiptTexts].
          return Promise.resolve(JSON.stringify([ADJACENT_ASK_TURNS, ADJACENT_ASK_RESULTS, 2, REAL_ASK_META, []]) as T);
        }
        if (cmd === "chat_watch") {
          // SAFETY: T is inferred as ChatWatchResult; current=2 matches this fixture's own total.
          return Promise.resolve({ current: 2, generation: 1, binding: binding() } as T);
        }
        if (cmd === "orchestrator_status") {
          // SAFETY: T is inferred as `string`; "blocked" is what surfaces the open ask under test.
          return Promise.resolve("blocked" as T);
        }
        // SAFETY: every other command this fixture's Chat mount invokes ignores its resolved value.
        return Promise.resolve(null as T);
      },
      listen: () => Promise.resolve(() => {}),
      orchestratorOf: async () => ({ project: "p", agent: "orch", surface: "surf1", kind: "orch" }),
      answerAtSession: async () => {},
      Composer: () => null,
      TerminalPane: () => null,
    };

    act(() => { root.render(<Chat project="p" dock="right" onDock={() => {}} onClose={() => {}} deps={deps} />); });
    await flush();
    await flush();

    expect(host.querySelector('[data-testid="ask-card"]')).not.toBeNull();
    expect(host.textContent).toContain("Yes");
    expect(host.textContent).toContain("answered");
  });
});

// #6668: the handoff offer needs a live agent in the pane.
// Chat opened onto a pane whose claude had died at 12:16; the gauge read the dead session's
// transcript at 92% and the unattended path fired a chain that would have TERMed the pane's zsh.
// Banner, countdown and auto-fire all hang off `bannerOffered`; these drills pin it to liveness.
describe("the handoff offer needs a live agent in the pane (#6668)", () => {
  const OVER_META = {
    model: "claude-fable-5-1", version: "2.1.257", branch: "main",
    context: { tokens: 920_000, window: 1_000_000, frac: 0.92 },
  };
  let host: HTMLDivElement;
  let root: Root;

  /** A pane is hosted (target non-null) and its status seed answers `status`; the transcript
   *  gauge reads 92%. `longRun` makes the injected Composer report full-auto on mount, the
   *  exact input the unattended auto-fire keys on. */
  function makeOverDeps(status: string, longRun = false) {
    const invokes: Array<{ cmd: string; args?: InvokeArgs }> = [];
    const traced: string[] = [];
    const deps: ChatDeps = {
      invoke: <T,>(cmd: string, args?: InvokeArgs): Promise<T> => {
        invokes.push({ cmd, args });
        if (cmd === "app_log") {
          // SAFETY: Chat's trace calls always pass { line: string }.
          traced.push((args as { line: string } | undefined)?.line ?? "");
          // SAFETY: Chat types app_log's return as void; the seam ignores whatever comes back.
          return Promise.resolve(undefined as T);
        }
        if (cmd === "orchestrator_chat") {
          // SAFETY: Chat types this call Promise<string> and parses the JSON; the envelope is the
          // Backfill shape with a gauge over HANDOFF_WARN_FRAC.
          return Promise.resolve(JSON.stringify([[], [], 0, OVER_META, []]) as T);
        }
        if (cmd === "chat_watch") {
          // SAFETY: Chat types this call Promise<ChatWatchResult>.
          return Promise.resolve({ current: 0, generation: 1, binding: binding("w9:p1") } as T);
        }
        if (cmd === "orchestrator_status") {
          // SAFETY: Chat types this call Promise<string> — herdr's status word for the pane.
          return Promise.resolve(status as T);
        }
        if (cmd === "handoff_now") {
          // SAFETY: Chat types this call Promise<string> — the chain's returned line.
          return Promise.resolve("handoff drilled" as T);
        }
        // SAFETY: unknown commands resolve to null, matching the real seam's unhandled default.
        return Promise.resolve(null as T);
      },
      listen: () => Promise.resolve(() => {}),
      orchestratorOf: async () => ({ project: "p", agent: "orch", surface: "w9:p1", kind: "orch" }),
      answerAtSession: async () => {},
      Composer: ({ onLongRunChange }) => {
        useEffect(() => { onLongRunChange(longRun); }, [onLongRunChange]);
        return null;
      },
      TerminalPane: () => null,
    };
    return { deps, invokes, traced };
  }
  const handoffs = (invokes: Array<{ cmd: string; args?: InvokeArgs }>) =>
    // SAFETY: Chat always invokes handoff_now with { project, reason } (startHandoff, Chat.tsx).
    invokes.filter(c => c.cmd === "handoff_now").map(c => (c.args as { reason: string } | undefined)?.reason);
  const bannerButton = () =>
    Array.from(host.querySelectorAll("button")).find(b => b.textContent?.trim() === "Hand off now") ?? null;

  beforeEach(() => {
    vi.useFakeTimers();
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
  });

  it("a registered pane with no agent (status unknown) at 92% shows no banner and never fires", async () => {
    const { deps, invokes, traced } = makeOverDeps("unknown", true);
    act(() => { root.render(<Chat project="p" dock="right" onDock={() => {}} onClose={() => {}} deps={deps} />); });
    await flush(); await flush();
    expect(bannerButton()).toBeNull();
    // The countdown clock and the auto-fire both get their full chance.
    await act(async () => { vi.advanceTimersByTime(HANDOFF_COUNTDOWN_MS + 2_000); });
    await flush();
    expect(handoffs(invokes)).toEqual([]);
    expect(bannerButton()).toBeNull();
    const withheld = traced.filter(l => l.startsWith("chat handoff gauge p:") && l.includes("withheld"));
    expect(withheld).toHaveLength(1);
    expect(withheld[0]).toContain("status=unknown");
    expect(withheld[0]).toContain("frac=0.92");
  });

  it("no pane recorded at all (status none) is the same silence", async () => {
    const { deps, invokes } = makeOverDeps("none", true);
    act(() => { root.render(<Chat project="p" dock="right" onDock={() => {}} onClose={() => {}} deps={deps} />); });
    await flush(); await flush();
    await act(async () => { vi.advanceTimersByTime(HANDOFF_COUNTDOWN_MS + 2_000); });
    await flush();
    expect(handoffs(invokes)).toEqual([]);
    expect(bannerButton()).toBeNull();
  });

  it("a live agent at 92% still gets the banner, and the countdown still fires", async () => {
    const { deps, invokes, traced } = makeOverDeps("idle");
    act(() => { root.render(<Chat project="p" dock="right" onDock={() => {}} onClose={() => {}} deps={deps} />); });
    await flush(); await flush();
    expect(bannerButton()).not.toBeNull();
    expect(traced.some(l => l.includes("banner withheld"))).toBe(false);
    await act(async () => { vi.advanceTimersByTime(HANDOFF_COUNTDOWN_MS + 500); });
    await flush();
    expect(handoffs(invokes)).toEqual(["countdown"]);
  });

  it("a live agent in full auto leaves unattended handoff to the app watcher", async () => {
    const { deps, invokes } = makeOverDeps("working", true);
    act(() => { root.render(<Chat project="p" dock="right" onDock={() => {}} onClose={() => {}} deps={deps} />); });
    await flush(); await flush(); await flush();
    expect(handoffs(invokes)).toEqual([]);
  });
});

describe("the transcript stays put while you read (#6697)", () => {
  let host: HTMLDivElement;
  let root: Root;
  let handlers: Map<string, Handler[]>;
  let scrolls: ReturnType<typeof vi.spyOn>;

  const fire = (event: string, payload: string) =>
    act(async () => { for (const cb of handlers.get(event) ?? []) cb({ payload }); });
  const turnRows = (after: number) => JSON.stringify({
    project: "p", generation: 1, sessionId: "s1", after, total: after + 1, results: [], meta: META,
    turns: [{ role: "assistant", blocks: [{ kind: "text", text: `line ${after}` }] }],
  });
  const transcript = () => {
    const el = host.querySelector<HTMLDivElement>(".overflow-y-auto");
    if (!el) throw new Error("transcript container missing");
    return el;
  };
  const jump = () => host.querySelector<HTMLButtonElement>('button[aria-label^="Jump to latest"]');
  /** Fake a tall transcript in a short viewport and park the scroll position. */
  const scrollTo = (top: number) => {
    const el = transcript();
    Object.defineProperty(el, "scrollHeight", { value: 1000, configurable: true });
    Object.defineProperty(el, "clientHeight", { value: 300, configurable: true });
    el.scrollTop = top;
    act(() => { el.dispatchEvent(new Event("scroll")); });
  };

  beforeEach(async () => {
    scrolls = vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    const d = makeDeps();
    handlers = d.handlers;
    act(() => { root.render(<Chat project="p" dock="right" onDock={() => {}} onClose={() => {}} deps={d.deps} />); });
    await flush();
    await flush();
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    scrolls.mockRestore();
  });

  it("pinned at the foot: a new turn follows to the bottom and no jump button shows", async () => {
    const before = scrolls.mock.calls.length;
    await fire("chat-rows", turnRows(0));
    await flush();
    expect(scrolls.mock.calls.length).toBe(before + 1);
    expect(jump()).toBeNull();
  });

  it("scrolled up: a new turn leaves the viewport where it is, and the arrow shows with a new-below dot", async () => {
    scrollTo(100);
    const btn = jump();
    expect(btn).not.toBeNull();
    expect(host.querySelector('[data-testid="chat-unseen"]')).toBeNull();

    const before = scrolls.mock.calls.length;
    await fire("chat-rows", turnRows(0));
    await flush();
    expect(scrolls.mock.calls.length).toBe(before);
    expect(transcript().scrollTop).toBe(100);
    expect(host.querySelector('[data-testid="chat-unseen"]')).not.toBeNull();
    expect(jump()?.getAttribute("aria-label")).toContain("new messages below");
  });

  it("clicking the arrow returns to the latest and hides itself", async () => {
    scrollTo(100);
    await fire("chat-rows", turnRows(0));
    await flush();
    const before = scrolls.mock.calls.length;
    const btn = jump();
    expect(btn).not.toBeNull();
    act(() => { btn?.click(); });
    expect(scrolls.mock.calls.length).toBe(before + 1);
    expect(jump()).toBeNull();

    // Re-pinned: the next turn follows again.
    await fire("chat-rows", turnRows(1));
    await flush();
    expect(scrolls.mock.calls.length).toBe(before + 2);
  });

  it("scrolling back within the threshold re-pins without the button", () => {
    scrollTo(100);
    expect(jump()).not.toBeNull();
    scrollTo(680); // 1000 - 680 - 300 = 20px from the foot, inside PIN_THRESHOLD_PX
    expect(jump()).toBeNull();
  });
});

describe("prose chips read with their question (#6702)", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it("a prose yes/no ask chips yes/no with the question as lead-in and tooltip", async () => {
    const d = makeDeps();
    // A hosted pane so the chips have a target; the ask arrives the live way, via chat-rows.
    const deps: ChatDeps = { ...d.deps, orchestratorOf: async () => ({ project: "p", agent: "orch", surface: "surf1", kind: "orch" }) };
    act(() => { root.render(<Chat project="p" dock="right" onDock={() => {}} onClose={() => {}} deps={deps} />); });
    await flush();
    await flush();
    const ask = "Want me to verify those handoff cards?";
    await act(async () => {
      for (const cb of d.handlers.get("chat-rows") ?? []) cb({ payload: JSON.stringify({
        project: "p", generation: 1, sessionId: "s1", after: 0, total: 1, results: [], meta: META,
        turns: [{ role: "assistant", blocks: [{ kind: "text", text: `Both are parked in testing. ${ask}` }] }],
      }) });
    });
    await flush();
    const chips = host.querySelector('[data-testid="suggestion-chips"]');
    expect(chips).not.toBeNull();
    expect(chips!.querySelector('[data-testid="suggestion-lead-in"]')!.textContent).toBe(ask);
    const buttons = [...chips!.querySelectorAll("button")].filter(b => b.getAttribute("aria-label") !== "Hide suggestions");
    expect(buttons.map(b => b.textContent)).toEqual(["yes", "no"]);
    expect(buttons.map(b => b.title)).toEqual([ask, ask]);
  });
});

// #5993, third reopen (app 0.3.162) — every reopen was diagnosed in code while the built app
// showed nothing, so the app now says WHY the row is hidden: one app_log line naming the first
// gate input that failed, deduped, and never a line while the chips are showing. The extractor
// case carries the turn's tail, which is the idiom the extractor missed.
describe("chip trace: the app names the input that hid the chips (#5993)", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  function tracingDeps(hosted = true) {
    const d = makeDeps();
    const lines: string[] = [];
    const deps: ChatDeps = {
      ...d.deps,
      invoke: <T,>(cmd: string, args?: InvokeArgs): Promise<T> => {
        if (cmd === "app_log") {
          // SAFETY: every app_log call in Chat.tsx passes a plain `{ line: string }` object.
          lines.push((args as { line: string } | undefined)?.line ?? "");
        }
        return d.deps.invoke<T>(cmd, args);
      },
      orchestratorOf: async () => hosted ? { project: "p", agent: "orch", surface: "surf1", kind: "orch" } : null,
    };
    return { deps, handlers: d.handlers, lines };
  }

  const chipLines = (lines: string[]) => lines.filter(l => l.startsWith("chat chips p:"));

  async function land(handlers: Map<string, Handler[]>, text: string) {
    await act(async () => {
      for (const cb of handlers.get("chat-rows") ?? []) cb({ payload: JSON.stringify({
        project: "p", generation: 1, sessionId: "s1", after: 0, total: 1, results: [], meta: META,
        turns: [{ role: "assistant", blocks: [{ kind: "text", text }] }],
      }) });
    });
    await flush();
  }

  it("an idle ask-less turn traces the extractor gap once, with the turn's tail", async () => {
    const { deps, handlers, lines } = tracingDeps();
    act(() => { root.render(<Chat project="p" dock="right" onDock={() => {}} onClose={() => {}} deps={deps} />); });
    await flush();
    await flush();
    await land(handlers, "Landed on the seat.\n\nNothing to swap.");
    await flush();
    expect(host.querySelector('[data-testid="suggestion-chips"]')).toBeNull();
    expect(chipLines(lines)).toEqual([
      'chat chips p: hidden by suggestions.length===0 (last turn ends: "Landed on the seat. Nothing to swap.") tally rendered=0 empty=1',
    ]);
  });

  // #7776: the session declares its ask through the sidecar; the chips are its options, every
  // one, before the asking turn reaches the transcript, and the regex extractor never runs.
  it("a declared ask chips every offered option, uncapped, before the asking turn lands (#7776)", async () => {
    const { deps, handlers, lines } = tracingDeps();
    act(() => { root.render(<Chat project="p" dock="right" onDock={() => {}} onClose={() => {}} deps={deps} />); });
    await flush();
    await flush();
    // The operator spoke last and the asking turn has not flushed: prose alone shows nothing.
    await act(async () => {
      for (const cb of handlers.get("chat-rows") ?? []) cb({ payload: JSON.stringify({
        project: "p", generation: 1, sessionId: "s1", after: 0, total: 1, results: [], meta: META,
        turns: [{ role: "user", blocks: [{ kind: "text", text: "go on" }] }],
      }) });
    });
    await flush();
    const options = [
      { label: "Stable", description: "the tested lane" }, { label: "Canary" }, { label: "Both" }, { label: "Neither" },
    ];
    const payload = {
      project: "p", session_id: "s1", tool_use_id: "ask-7776", open: true, visible: true,
      kind: "AskUserQuestion",
      ask: { question: "Which release lane?", options, multi: false },
      questions: [{
        header: "Lane", question: "Which release lane?", multiSelect: false,
        options: options.map(o => ({ label: o.label, description: o.description ?? "" })),
      }],
    };
    await act(async () => { for (const cb of handlers.get("orch-ask") ?? []) cb({ payload }); });
    await flush();
    const chips = host.querySelector('[data-testid="suggestion-chips"]');
    expect(chips).not.toBeNull();
    const buttons = [...chips!.querySelectorAll("button")].filter(b => b.getAttribute("aria-label") !== "Hide suggestions");
    expect(buttons.map(b => b.textContent)).toEqual(["Stable", "Canary", "Both", "Neither"]);
    expect(buttons[0].title).toBe("the tested lane");
    expect(chips!.querySelector('[data-testid="suggestion-lead-in"]')!.textContent).toBe("Which release lane?");
    expect(chipLines(lines)).toEqual(["chat chips p: rendered source=declared n=4 tally rendered=1 empty=0"]);
    await act(async () => { for (const cb of handlers.get("orch-ask") ?? []) cb({ payload: { ...payload, open: false } }); });
    await flush();
    expect(host.querySelector('[data-testid="suggestion-chips"]')).toBeNull();
  });

  it("a relay_ask declares a question with no options: the card shows it, no chip is invented, its own tool_result does not close it (#7776)", async () => {
    const { deps, handlers, lines } = tracingDeps();
    act(() => { root.render(<Chat project="p" dock="right" onDock={() => {}} onClose={() => {}} deps={deps} />); });
    await flush();
    await flush();
    const question = "Which sha is the base?";
    const payload = {
      project: "p", session_id: "s1", tool_use_id: "toolu_RELAY", open: true, visible: true,
      kind: "relay_ask",
      ask: { question, options: [], multi: false },
      questions: [{ header: "ask", question, multiSelect: false, options: [] }],
    };
    await act(async () => { for (const cb of handlers.get("orch-ask") ?? []) cb({ payload }); });
    await flush();
    expect(host.querySelector('[data-testid="ask-card"]')?.textContent).toContain(question);
    expect(host.querySelector('[data-testid="suggestion-chips"]')).toBeNull();
    expect(chipLines(lines)).toEqual(["chat chips p: hidden by declared without options"]);
    // The relay_ask tool returns at once, so its tool_result is a receipt, not the answer.
    await act(async () => {
      for (const cb of handlers.get("chat-rows") ?? []) cb({ payload: JSON.stringify({
        project: "p", generation: 1, sessionId: "s1", after: 0, total: 1,
        results: [{ tool_id: "toolu_RELAY", ok: true, preview: "asked" }], meta: META,
        turns: [{ role: "assistant", blocks: [{ kind: "tool", text: "", tool: "mcp__plugin_trantor_relay__relay_ask", tool_id: "toolu_RELAY" }] }],
      }) });
    });
    await flush();
    expect(host.querySelector('[data-testid="ask-card"]')?.textContent).toContain(question);
  });

  it("a working orchestrator traces 'working', and the pushed idle flips the row on with no further line", async () => {
    const { deps, handlers, lines } = tracingDeps();
    act(() => { root.render(<Chat project="p" dock="right" onDock={() => {}} onClose={() => {}} deps={deps} />); });
    await flush();
    await flush();
    await act(async () => {
      for (const cb of handlers.get("orch-status") ?? []) cb({ payload: JSON.stringify({ project: "p", generation: 1, status: "working" }) });
    });
    await land(handlers, "Staged on the seat. Say the word and it goes in.");
    expect(host.querySelector('[data-testid="suggestion-chips"]')).toBeNull();
    expect(chipLines(lines)).toEqual(["chat chips p: hidden by working"]);
    await act(async () => {
      for (const cb of handlers.get("orch-status") ?? []) cb({ payload: JSON.stringify({ project: "p", generation: 1, status: "idle" }) });
    });
    await flush();
    const chips = host.querySelector('[data-testid="suggestion-chips"]');
    expect(chips).not.toBeNull();
    expect([...chips!.querySelectorAll("button")].filter(b => b.getAttribute("aria-label") !== "Hide suggestions").map(b => b.textContent)).toEqual(["yes"]);
    expect(chipLines(lines)).toEqual([
      "chat chips p: hidden by working",
      "chat chips p: rendered source=prose n=1 tally rendered=1 empty=0",
    ]);
  });

  it("no hosted pane traces 'no target'", async () => {
    const { deps, handlers, lines } = tracingDeps(false);
    act(() => { root.render(<Chat project="p" dock="right" onDock={() => {}} onClose={() => {}} deps={deps} />); });
    await flush();
    await flush();
    await land(handlers, "Just say the word and I'll ship it.");
    expect(chipLines(lines)).toEqual(["chat chips p: hidden by no target"]);
  });
});

// #11649 — the chat mirrors Claude Code's own suggested next prompt, which arrives on the orch-status
// payload (the Rust watcher reads it off the idle pane). It leads the row and the prose guesses
// stand down while it exists; a payload without it, or a working turn, takes it away.
describe("Claude Code's own suggested next prompt (#11649)", () => {
  let host: HTMLDivElement;
  let root: Root;
  const GHOST = "ok, ping me when the header changes are ready";

  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  const chipLabels = () => [...(host.querySelector('[data-testid="suggestion-chips"]')?.querySelectorAll("button") ?? [])]
    .filter(b => b.getAttribute("aria-label") !== "Hide suggestions").map(b => b.textContent);
  const status = async (handlers: Map<string, ((ev: { payload: unknown }) => void)[]>, payload: { status?: string; suggestion?: string | null }) => {
    await act(async () => { for (const cb of handlers.get("orch-status") ?? []) cb({ payload: { project: "p", generation: 1, ...payload } }); });
    await flush();
  };

  it("leads the row, replaces the prose guesses, and goes when the payload stops carrying it", async () => {
    const d = makeDeps();
    const deps: ChatDeps = { ...d.deps, orchestratorOf: async () => ({ project: "p", agent: "orch", surface: "surf1", kind: "orch" }) };
    act(() => { root.render(<Chat project="p" dock="right" onDock={() => {}} onClose={() => {}} deps={deps} />); });
    await flush();
    await flush();
    await act(async () => {
      for (const cb of d.handlers.get("chat-rows") ?? []) cb({ payload: JSON.stringify({
        project: "p", generation: 1, sessionId: "s1", after: 0, total: 1, results: [], meta: META,
        turns: [{ role: "assistant", blocks: [{ kind: "text", text: "Both are parked in testing. Want me to verify those handoff cards?" }] }],
      }) });
    });
    await flush();
    expect(chipLabels()).toEqual(["yes", "no"]);

    await status(d.handlers, { status: "idle", suggestion: GHOST });
    expect(chipLabels()).toEqual([GHOST]);
    expect(host.querySelector('[data-testid="suggestion-lead-in"]')!.textContent).toBe("Claude Code suggests");

    await status(d.handlers, { status: "working", suggestion: null });
    expect(host.querySelector('[data-testid="suggestion-chips"]')).toBeNull();

    await status(d.handlers, { status: "idle", suggestion: null });
    expect(chipLabels()).toEqual(["yes", "no"]);
  });

  it("shows even when the last turn asked nothing, since Claude Code offers one after any turn", async () => {
    const d = makeDeps();
    const deps: ChatDeps = { ...d.deps, orchestratorOf: async () => ({ project: "p", agent: "orch", surface: "surf1", kind: "orch" }) };
    act(() => { root.render(<Chat project="p" dock="right" onDock={() => {}} onClose={() => {}} deps={deps} />); });
    await flush();
    await flush();
    await status(d.handlers, { status: "idle", suggestion: GHOST });
    expect(chipLabels()).toEqual([GHOST]);
  });
});

// #11851: an idle compaction (Claude Code compacting before the prompt cache expires) reaches the
// feed as a quiet divider turn; an ordinary compaction sends no turn, so no notice appears.
describe("Chat idle compaction notice (#11851)", () => {
  const NOTICE = "Claude Code compacted this session while it sat idle, before its prompt cache expired. Earlier messages are now a summary.";
  let host: HTMLDivElement;
  let root: Root;

  const mountAndFire = async (turns: unknown[]) => {
    const d = makeDeps();
    act(() => { root.render(<Chat project="p" dock="right" onDock={() => {}} onClose={() => {}} deps={d.deps} />); });
    await flush();
    await flush();
    await act(async () => {
      for (const cb of d.handlers.get("chat-rows") ?? []) cb({ payload: rowsPayload({ after: 0, total: 1, turns }) });
    });
    await flush();
  };

  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it("shows the notice as one divider line for an idle compaction", async () => {
    await mountAndFire([{ role: "system", blocks: [{ kind: "divider", text: NOTICE }] }]);
    const lines = Array.from(host.querySelectorAll("div")).filter(el => el.textContent === NOTICE && el.children.length === 0);
    expect(lines).toHaveLength(1);
  });

  it("shows no notice for an ordinary compaction", async () => {
    await mountAndFire([]);
    expect(host.textContent).not.toContain("prompt cache expired");
  });
});

// #14084: the prompt timeline reads the send time and the changed files off the chat's own
// bubbles, so both doors are pinned here: the mount backfill and the live chat-rows push.
// #14250: the reply's first line and the worked ms ride the same bubbles.
describe("prompt timeline facts on the bubbles (#14084, #14250)", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  const mountWithBackfill = async (turns: unknown[], total: number) => {
    const d = makeDeps();
    const invoke = <T,>(cmd: string): Promise<T> => {
      if (cmd === "orchestrator_chat") {
        // SAFETY: Chat types this call Promise<string> and parses the JSON; the envelope is the
        // Backfill tuple carrying real turns, so the mount read renders them.
        return Promise.resolve(JSON.stringify([turns, [], total, META, []]) as T);
      }
      return d.deps.invoke<T>(cmd);
    };
    act(() => { root.render(<Chat project="p" dock="right" onDock={() => {}} onClose={() => {}} deps={{ ...d.deps, invoke }} />); });
    await flush();
    await flush();
    return d;
  };

  it("a prompt bubble carries its send time and the files its reply edited, and the list grows live", async () => {
    const user = { role: "user", blocks: [{ kind: "text", text: "fix the login" }], ts: 1_700_000_000_000 };
    const editA = { role: "assistant", blocks: [{ kind: "tool", text: "src/a.ts", tool: "Edit", path: "src/a.ts" }] };
    const d = await mountWithBackfill([user, editA], 2);
    const bubble = host.querySelector<HTMLElement>('[data-prompt-id="0.0"]');
    expect(bubble?.getAttribute("data-prompt-ts")).toBe("1700000000000");
    expect(bubble?.getAttribute("data-prompt-files")).toBe(JSON.stringify(["src/a.ts"]));

    // The live door: a pushed batch adds a second edit for the same prompt.
    await act(async () => {
      for (const cb of d.handlers.get("chat-rows") ?? []) cb({
        payload: rowsPayload({ after: 2, total: 3, turns: [
          { role: "assistant", blocks: [{ kind: "tool", text: "src/b.rs", tool: "Write", path: "src/b.rs" }] },
        ] }),
      });
    });
    await flush();
    const grown = host.querySelector<HTMLElement>('[data-prompt-id="0.0"]');
    expect(grown?.getAttribute("data-prompt-ts")).toBe("1700000000000");
    expect(grown?.getAttribute("data-prompt-files")).toBe(JSON.stringify(["src/a.ts", "src/b.rs"]));
  });

  it("a prompt with no time and no edits carries neither fact, never a placeholder", async () => {
    await mountWithBackfill([{ role: "user", blocks: [{ kind: "text", text: "hello" }] }], 1);
    const bubble = host.querySelector<HTMLElement>('[data-prompt-id="0.0"]');
    expect(bubble?.hasAttribute("data-prompt-ts")).toBe(false);
    expect(bubble?.hasAttribute("data-prompt-files")).toBe(false);
  });

  it("#14250: a prompt bubble carries its reply's first line and the ms the work ran", async () => {
    const turns = [
      { role: "user", blocks: [{ kind: "text", text: "fix the login" }], ts: 1_700_000_000_000 },
      { role: "assistant", blocks: [{ kind: "tool", text: "src/a.ts", tool: "Edit", path: "src/a.ts" }], ts: 1_700_000_061_000 },
      { role: "assistant", blocks: [{ kind: "text", text: "Done.\nEverything landed." }], ts: 1_700_000_181_000 },
    ];
    await mountWithBackfill(turns, 3);
    const bubble = host.querySelector<HTMLElement>('[data-prompt-id="0.0"]');
    expect(bubble?.getAttribute("data-prompt-reply")).toBe("Done.");
    expect(bubble?.getAttribute("data-prompt-worked-ms")).toBe("181000");
  });

  it("#14250: a prompt with no answer yet carries neither reply nor worked time", async () => {
    await mountWithBackfill([{ role: "user", blocks: [{ kind: "text", text: "hello" }], ts: 1_700_000_000_000 }], 1);
    const bubble = host.querySelector<HTMLElement>('[data-prompt-id="0.0"]');
    expect(bubble?.hasAttribute("data-prompt-reply")).toBe(false);
    expect(bubble?.hasAttribute("data-prompt-worked-ms")).toBe(false);
  });
});

describe("terminal prompts before transcript flush (#16346)", () => {
  let host: HTMLDivElement;
  let root: Root;
  const question = {
    project: "p", session_id: "s1", tool_use_id: "first", open: true, visible: true,
    kind: "AskUserQuestion", questions: askBlock.ask, ts: 11,
  };
  const autoLabel = "Yes, and switch to auto mode · auto mode handles these prompts for you";
  const options = ["Yes", autoLabel, "No"].map((label, i) => ({ id: `permission:${i}`, label }));
  const permission = {
    ...question, kind: "permission", tool_use_id: "second", questions: [],
    dialog: { id: "second", kind: "permission", title: "Allow Bash?", text: "pwd",
      options: [{ id: "allow", label: "Allow once" }, { id: "deny", label: "Deny" }] },
  };
  beforeEach(() => {
    const mem = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => mem.get(key) ?? null,
      setItem: (key: string, value: string) => { mem.set(key, value); },
    });
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    takeWorkspaceSeat("p");
    vi.unstubAllGlobals();
  });
  const button = (name: string) => [...host.querySelectorAll("button")].find(b => b.textContent === name);
  const mount = async (screen: Promise<string> = Promise.resolve("Trust folder? [REDACTED]"), openTerminal?: () => void, agent = "claude", boundAgent: string | null = agent) => {
    const { deps, handlers } = makeDeps();
    const logs: string[] = [];
    const original = deps.invoke;
    const answer = vi.fn<ChatDeps["answerAtSession"]>(async () => {});
    deps.answerAtSession = answer;
    deps.orchestratorOf = async () => ({ project: "p", agent: "orch", surface: "surf1", kind: "orch" });
    deps.Composer = ({ live }) => <button disabled={!live}>Send message</button>;
    deps.invoke = async <T,>(cmd: string, args?: InvokeArgs) => {
      if (cmd === "pane_agent") {
        // SAFETY: pane_agent returns the detected provider independently of the transcript.
        return agent as T;
      }
      if (cmd === "chat_watch") {
        const result = await original<{ current: number; generation: number; binding: { agent?: string } }>(cmd, args);
        // SAFETY: chat_watch retains its IPC shape; this fixture changes only the bound agent.
        return { ...result, binding: boundAgent === null ? null : { ...result.binding, agent: boundAgent } } as T;
      }
      if (cmd === "app_log" && args && "line" in args) logs.push(String(args.line));
      if (cmd === "ask_target") {
        // SAFETY: this command returns the resolved pane id as a string.
        return "surf1" as T;
      }
      if (cmd === "chat_permission_options") {
        // SAFETY: native preview returns the numbered rows from this session.
        return options as T;
      }
      if (cmd === "chat_prompt_screen") {
        // SAFETY: the screen command returns a string for the bound, blocked session.
        return await screen as T;
      }
      return original<T>(cmd, args);
    };
    type Status = { project: string; generation: number; pane: string; status: string };
    const fire = async (event: string, payload: AskEventPayload | Status) => {
      await act(async () => { for (const cb of handlers.get(event) ?? []) cb({ payload }); });
    };
    await act(async () => { root.render(<Chat renderHeader={state => <ChatHeader state={state} brand="claude" />} onOpenTerminal={openTerminal} project="p" dock="pane" variant="v2" onDock={() => {}} onClose={() => {}} deps={deps} />); });
    const status = (value: string) => fire("orch-status", { project: "p", generation: 1, pane: "surf1", status: value });
    return { fire, status, answer, logs };
  };

  it.each([null, "claude"])("shows the live Codex pane while choice is Claude and binding is %s", async boundAgent => {
    await mount(undefined, undefined, "codex", boundAgent);
    expect(host.querySelector('header[aria-label="Chat"] [data-brand]')?.getAttribute("data-brand")).toBe("Codex");
  });

  it("shows Codex when the pane and watched binding agree", async () => {
    await mount(undefined, undefined, "codex");
    expect(host.querySelector('header[aria-label="Chat"] [data-brand]')?.getAttribute("data-brand")).toBe("Codex");
  });

  it("opens Terminal once and copies Other when delivery finds a changed prompt", async () => {
    const openTerminal = vi.fn();
    const { fire, status, answer } = await mount(undefined, openTerminal);
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    await status("blocked");
    await fire("orch-ask", question);
    answer.mockRejectedValueOnce("The terminal prompt changed. Nothing was sent.");
    const input = host.querySelector<HTMLInputElement>('input[placeholder^="Other"]')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Wait until Friday");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { button("Send")!.click(); });
    expect(writeText).toHaveBeenCalledWith("Wait until Friday");
    expect(openTerminal).toHaveBeenCalledTimes(1);
    expect(host.textContent).not.toContain("Nothing was sent");
  });

  it("keeps only the replacement, ignores late closes and unlocks Send on unblock", async () => {
    const { fire, status, answer } = await mount();
    await status("blocked");
    await fire("orch-ask", question);
    expect(host.textContent).toContain("Ship it?");
    expect(button("Send message")?.disabled).toBe(true);
    await fire("orch-ask", { ...permission, session_id: "other" });
    expect(host.textContent).not.toContain("Allow Bash?");
    await fire("orch-ask", permission);
    expect(host.textContent).not.toContain("Ship it?");
    await fire("orch-ask", { ...question, open: false });
    expect(host.textContent).toContain("Allow Bash?");
    expect(host.textContent).toContain("pwd");
    await act(async () => { button("No")?.click(); });
    expect(answer).toHaveBeenCalledWith(expect.objectContaining({
      generation: 1, sessionId: "s1", toolId: "second", choice: "permission:2", dialog: { ...permission.dialog, options },
    }));
    await status("idle");
    expect(host.textContent).not.toContain("Allow Bash?");
    expect(button("Send message")?.disabled).toBe(false);
  });

  it("waits for a block, ignores an older replay and clears the dialog on close", async () => {
    const { fire, status, answer } = await mount();
    const latest = { ...permission, ts: 22 };
    await fire("orch-ask", latest);
    expect(button("Yes")).toBeUndefined();
    await status("blocked");
    await fire("orch-ask", question);
    expect(button("Yes")?.disabled).toBe(false);
    await fire("orch-ask", { ...latest, open: false });
    expect(button("Yes")).toBeUndefined();
    expect(button("Open Terminal")).toBeDefined();
    expect(answer).not.toHaveBeenCalled();
  });

  it("accepts a nested picker while the pane reports working and retires it at idle", async () => {
    const { fire, status, answer } = await mount();
    await status("working");
    await fire("orch-ask", { ...question, tool_use_id: "repl_inner" });
    expect(button("Send message")?.disabled).toBe(true);
    const no = host.querySelectorAll<HTMLButtonElement>('[data-testid="ask-card"] button')[1];
    await act(async () => { no.click(); });
    expect(answer).toHaveBeenCalledWith(expect.objectContaining({
      generation: 1, project: "p", sessionId: "s1", toolId: "repl_inner", ts: 11,
      questions: question.questions, answers: [{ picks: [1], other: null }],
    }));
    await status("idle");
    expect(host.textContent).not.toContain("Ship it?");
    expect(button("Send message")?.disabled).toBe(false);
  });

  it("replaces enum choices with the same tool id and submits only the current offer", async () => {
    const { fire, status, answer } = await mount();
    await status("blocked");
    const form = (label: string) => ({ ...permission, kind: "elicitation", dialog: {
      ...permission.dialog, kind: "elicitation", title: "Choose a lane", options: [{ id: "value:0", label }],
    } });
    await fire("orch-ask", form("Canary"));
    expect(button("Canary")).toBeDefined();
    await fire("orch-ask", form("Stable"));
    expect(button("Canary")).toBeUndefined();
    await act(async () => { button("Stable")?.click(); });
    expect(answer).toHaveBeenCalledWith(expect.objectContaining({ choice: "value:0", dialog: form("Stable").dialog }));
  });

  it("opens the bound terminal for an unknown block and clears its preview on unblock", async () => {
    const { status, answer } = await mount();
    await status("blocked");
    expect(host.textContent).toContain("Trust folder? [REDACTED]");
    expect(button("Send message")?.disabled).toBe(true);
    await act(async () => { button("Open Terminal")?.click(); });
    expect(takeWorkspaceSeat("p")).toBe("orchestrator");
    expect(answer).not.toHaveBeenCalled();
    await status("working");
    expect(host.textContent).not.toContain("Trust folder?");
    expect(button("Open Terminal")).toBeUndefined();
    expect(button("Send message")?.disabled).toBe(false);
  });

  it("shows Codex's blocked screen and Open Terminal without Claude permission buttons", async () => {
    const openTerminal = vi.fn();
    const { fire, status, answer } = await mount(Promise.resolve("Codex permission preview"), openTerminal, "codex");
    await status("blocked");
    await fire("orch-ask", permission);
    expect(host.textContent).toContain("Codex permission preview");
    expect(button("Yes")).toBeUndefined();
    expect(button("No")).toBeUndefined();
    expect(button("Send message")?.disabled).toBe(true);
    await act(async () => button("Open Terminal")?.click());
    expect(openTerminal).toHaveBeenCalledOnce();
    expect(answer).not.toHaveBeenCalled();
  });

  it("drops a queued click when the prompt changes before the input queue drains", async () => {
    const { fire, status, answer, logs } = await mount();
    await status("blocked");
    await fire("orch-ask", permission);
    let finish!: () => void;
    answer.mockImplementationOnce(() => new Promise<void>(done => { finish = done; }));
    await act(async () => { button("No")?.click(); });
    expect(answer).toHaveBeenCalledOnce();
    await fire("orch-ask", question);
    const no = host.querySelectorAll<HTMLButtonElement>('[data-testid="ask-card"] button')[1];
    expect(no.disabled).toBe(false);
    await act(async () => { no.click(); });
    await fire("orch-ask", { ...question, tool_use_id: "third" });
    await act(async () => { finish(); });
    expect(answer).toHaveBeenCalledOnce();
    const stale = logs.filter(line => line.startsWith("ask stale "));
    expect(stale).toHaveLength(1);
    expect(stale[0]).toContain("reason=chat-offer stage=input-queue session=s1 tool=first");
    expect(stale[0]).toContain("current_tool=third offer_changed=true status=blocked visible=true");
    expect(stale[0]).not.toContain("Ship it?");
  });

  it("lets Settings hide previews and choices while keeping the Send lock and terminal link", async () => {
    const { fire, status } = await mount();
    const settingsHost = document.createElement("div");
    const settings = createRoot(settingsHost);
    try {
      await act(async () => { settings.render(<SessionsPage project="p" projects={["p"]} query="terminal prompts" />); });
      const toggle = settingsHost.querySelector<HTMLButtonElement>('[role="switch"]');
      expect(toggle?.getAttribute("aria-checked")).toBe("true");
      await act(async () => { toggle?.click(); });
      expect(localStorage.getItem("trantor.chat.terminalPrompts")).toBe("off");
      await status("blocked");
      expect(host.textContent).not.toContain("Trust folder?");
      await fire("orch-ask", permission);
      expect(button("No")).toBeUndefined();
      expect(button("Send message")?.disabled).toBe(true);
      expect(button("Open Terminal")).toBeDefined();
      await act(async () => { toggle?.click(); });
      expect(button("No")).toBeDefined();
    } finally {
      act(() => settings.unmount());
    }
  });

  it("shows the live rows in order and sends option two with the complete offer", async () => {
    const { fire, status, answer } = await mount();
    await status("blocked");
    await fire("orch-ask", permission);
    expect([...host.querySelectorAll('[aria-label="Terminal prompt"] button')].map(b => b.textContent))
      .toEqual(["Yes", autoLabel, "No", "Open Terminal"]);
    await act(async () => { button(autoLabel)?.click(); });
    expect(answer).toHaveBeenCalledWith(expect.objectContaining({
      choice: "permission:1", dialog: { ...permission.dialog, options },
    }));
  });

  it("discards screen reads overtaken by a known picker", async () => {
    let resolve!: (value: string) => void;
    const { fire, status } = await mount(new Promise<string>(done => { resolve = done; }));
    await status("blocked");
    await fire("orch-ask", question);
    await act(async () => { resolve("obsolete preview"); });
    expect(host.textContent).not.toContain("obsolete preview");
    await status("idle");
    expect(host.textContent).not.toContain("Ship it?");
  });
});
