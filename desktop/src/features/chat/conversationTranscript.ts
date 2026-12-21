import { useEffect, useMemo, useSyncExternalStore } from "react";
import type { ChatDeps } from "./Chat";
import { agentName, type SwitchRun } from "./switch/state";
import { emptyChat, type ChatState, type Turn } from "./streaming";

export type TranscriptSwitchState = { project: string; runs: SwitchRun[]; switching: boolean };
export const TRANSCRIPT_LIMITS = { projects: 8, segments: 6, turns: 500, characters: 512_000 };
type Segment = { session: string; chat: ChatState; rendered: ChatState; boundary: Turn; runId?: string; since: number; until: number };
type Conversation = {
  session: string | null; chat: ChatState; past: Segment[]; boundAt: number;
  pending: boolean; pendingRun: SwitchRun | null; switching: boolean; trimmed: boolean;
};
const initial = (): Conversation => ({ session: null, chat: emptyChat, past: [], boundAt: 0, pending: false, pendingRun: null, switching: false, trimmed: false });
const boundary = (run?: SwitchRun | null): Turn => ({ role: "system", blocks: [{ kind: "divider", session_boundary: true,
  text: run?.result?.ok ? `Switched to ${agentName(run.agent)}${run.finishedAt === undefined ? "" : ` · ${Math.max(0, Math.round((run.finishedAt - run.startedAt) / 1000))} s`}` : "session continued",
}] });
const trimmedNotice: Turn = { role: "system", blocks: [{ kind: "divider", text: "Earlier messages are available in Sessions." }] };

// Bound snapshots only when archiving or leaving the view, never on each streaming update.
function retain(chat: ChatState) {
  const turns: Turn[] = [];
  const results: ChatState["results"] = {};
  let size = 0;
  for (let index = chat.turns.length - 1; index >= 0 && turns.length < TRANSCRIPT_LIMITS.turns; index--) {
    const turn = chat.turns[index];
    const found = turn.blocks.flatMap(block => block.tool_id && chat.results[block.tool_id] && !results[block.tool_id] ? [chat.results[block.tool_id]] : []);
    const cost = JSON.stringify(turn).length + found.reduce((sum, result) => sum + JSON.stringify(result).length, 0);
    if (size + cost > TRANSCRIPT_LIMITS.characters) break;
    size += cost; turns.unshift(turn);
    for (const result of found) results[result.tool_id] = result;
  }
  return { chat: { ...chat, turns, results, receiptTexts: [] }, trimmed: turns.length < chat.turns.length };
}

function renderArchive(chat: ChatState, ordinal: number): ChatState {
  const id = (tool: string) => `previous:${ordinal}:${tool}`;
  const turns = chat.turns.map(turn => ({ ...turn, queued: undefined,
    blocks: turn.blocks.map(block => block.tool_id ? { ...block, tool_id: id(block.tool_id) } : block),
  }));
  const results: ChatState["results"] = {};
  for (const result of Object.values(chat.results)) results[id(result.tool_id)] = { ...result, tool_id: id(result.tool_id) };
  return { ...chat, turns, results };
}

function transcriptStore(project: string, continuing: boolean) {
  let state = initial();
  let ordinal = 0;
  const listeners = new Set<() => void>();
  const publish = (next: Conversation) => { state = next; for (const fn of listeners) fn(); };
  return {
    get: () => state,
    subscribe: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; },
    update: (action: (chat: ChatState) => ChatState) => {
      const chat = action(state.chat);
      if (chat !== state.chat) publish({ ...state, chat });
    },
    invalidate: () => { if (continuing && !state.pending) publish({ ...state, pending: true }); },
    observeSwitch: (snapshot: TranscriptSwitchState) => {
      if (!continuing || snapshot.project !== project) return;
      const runs = snapshot.runs.filter(run => run.project === project);
      let changed = false;
      const claimed = new Set(state.past.flatMap(segment => segment.runId ? [segment.runId] : []));
      const past = state.past.map(segment => {
        const run = runs.find(run => segment.runId ? segment.runId === run.id : !claimed.has(run.id) && run.startedAt >= segment.since && run.startedAt <= segment.until);
        if (!run) return segment;
        claimed.add(run.id);
        const next = boundary(run);
        if (segment.runId === run.id && segment.boundary.blocks[0].text === next.blocks[0].text) return segment;
        changed = true;
        return { ...segment, runId: run.id, boundary: next };
      });
      const pendingRun = runs.find(run => !run.result && !past.some(segment => segment.runId === run.id) &&
        (!state.session || run.startedAt >= state.boundAt)) ?? runs.find(run => run.id === state.pendingRun?.id) ?? state.pendingRun;
      const pending = state.pending || !!pendingRun && !pendingRun.result && !past.some(segment => segment.runId === pendingRun.id);
      // A remounted composer has no records until its shared observer seeds; absence cannot finish a known run.
      const switching = snapshot.switching || state.switching && !!pendingRun && !pendingRun.result && !runs.some(run => run.id === pendingRun.id);
      if (changed || state.switching !== switching || pending !== state.pending || pendingRun !== state.pendingRun) {
        publish({ ...state, past: changed ? past : state.past, switching, pendingRun, pending });
      }
    },
    bind: (session: string) => {
      if (session === state.session) {
        if (state.pending && !state.switching) publish({ ...state, pending: false, pendingRun: null });
        return state.chat;
      }
      const now = Date.now();
      if (!continuing || !state.session || !state.pending) {
        publish({ ...initial(), session, boundAt: now, switching: state.switching, pendingRun: state.pendingRun });
        return state.chat;
      }
      const { chat, past } = state;
      const previous = past[past.length - 1];
      if (!chat.turns.length && previous?.session === session) {
        publish({ ...state, session, chat: previous.chat, past: past.slice(0, -1), boundAt: now, pending: false, pendingRun: null });
      } else {
        const retained = retain(chat);
        const segment: Segment = { session: state.session, chat: retained.chat, rendered: renderArchive(retained.chat, ordinal++),
          boundary: boundary(state.pendingRun), runId: state.pendingRun?.id, since: state.boundAt, until: now };
        const history = chat.turns.length ? [...past, segment] : past;
        const resumed = [...past].reverse().find(segment => segment.session === session);
        publish({ ...state, session, boundAt: now, pending: false,
          past: history.slice(-TRANSCRIPT_LIMITS.segments),
          chat: { ...emptyChat, seen: resumed?.chat.seen ?? 0 },
          trimmed: state.trimmed || retained.trimmed || history.length > TRANSCRIPT_LIMITS.segments,
        });
      }
      return state.chat;
    },
    release: () => {
      if (!continuing || listeners.size) return;
      const retained = retain(state.chat);
      publish({ ...state, chat: retained.chat, trimmed: state.trimmed || retained.trimmed });
    },
    clear: () => {
      publish({ ...state, past: [], pending: false, pendingRun: null, trimmed: false, chat: { ...emptyChat, seen: state.chat.seen } });
    },
  };
}

type Cached = { project: string; connection: ChatDeps["invoke"]; store: ReturnType<typeof transcriptStore> };
const conversations: Cached[] = [];
const resetEvent = (project: string) => `chat-clear-retained:${project}`;
export function clearConversationTranscript(project: string) {
  for (const entry of conversations) if (entry.project === project) entry.store.clear();
  window.dispatchEvent(new Event(resetEvent(project)));
}
function retainedStore(project: string, connection: ChatDeps["invoke"]) {
  const index = conversations.findIndex(entry => entry.project === project && entry.connection === connection);
  const entry = index >= 0 ? conversations.splice(index, 1)[0] : { project, connection, store: transcriptStore(project, true) };
  conversations.push(entry);
  if (conversations.length > TRANSCRIPT_LIMITS.projects) conversations.shift();
  return entry.store;
}

export function useConversationTranscript(connection: ChatDeps, project: string, seat: string, machine?: string, sessionId?: string) {
  const local = seat === "orchestrator" && !machine && !sessionId;
  const store = useMemo(() => local ? retainedStore(project, connection.invoke) : transcriptStore(project, false),
    [connection.invoke, project, local, seat, machine, sessionId]);
  const state = useSyncExternalStore(store.subscribe, store.get);
  useEffect(() => {
    // An open view can outlive its LRU entry; New chat must still clear that view.
    const clear = () => store.clear();
    if (local) window.addEventListener(resetEvent(project), clear);
    return () => { window.removeEventListener(resetEvent(project), clear); store.release(); };
  }, [store, local, project]);
  const archive = useMemo(() => {
    const results: ChatState["results"] = {};
    for (const segment of state.past) Object.assign(results, segment.rendered.results);
    return { turns: state.past.flatMap(segment => [...segment.rendered.turns, segment.boundary]), results };
  }, [state.past]);
  const visible = useMemo(() => !state.past.length && !state.trimmed ? state.chat : ({ ...state.chat,
    turns: [...(state.trimmed ? [trimmedNotice] : []), ...archive.turns, ...state.chat.turns],
    results: { ...archive.results, ...state.chat.results }, continued: !!state.past.length,
  }), [archive, state.chat, state.past.length, state.trimmed]);
  return { chat: state.chat, visible, setChat: store.update, bindTranscript: store.bind,
    invalidateTranscript: store.invalidate, onSwitchState: store.observeSwitch, switching: state.switching };
}
