import { useMemo, useSyncExternalStore } from "react";
import type { ChatDeps } from "./Chat";
import { emptyChat, type ChatState, type Turn } from "./streaming";

type Segment = { session: string; chat: ChatState };
type Conversation = { session: string | null; chat: ChatState; past: Segment[]; cursors: Record<string, number> };
const initial = (): Conversation => ({ session: null, chat: emptyChat, past: [], cursors: {} });
const boundary: Turn = { role: "system", blocks: [{ kind: "divider", text: "session continued" }] };

function transcriptStore() {
  let state = initial();
  const listeners = new Set<() => void>();
  const publish = (next: Conversation) => { state = next; for (const fn of listeners) fn(); };
  return {
    get: () => state,
    subscribe: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; },
    update: (action: (chat: ChatState) => ChatState) => {
      const chat = action(state.chat);
      if (chat !== state.chat) publish({ ...state, chat });
    },
    bind: (session: string) => {
      if (session === state.session) return state.chat;
      const { chat, past } = state;
      const cursors = state.session ? { ...state.cursors, [state.session]: chat.seen } : state.cursors;
      const previous = past[past.length - 1];
      // A failed successor that wrote nothing must not duplicate the predecessor on rollback.
      if (!chat.turns.length && previous?.session === session) {
        publish({ session, chat: previous.chat, past: past.slice(0, -1), cursors });
      } else {
        publish({ session, cursors,
          past: state.session && chat.turns.length ? [...past, { session: state.session, chat }] : past,
          chat: { ...emptyChat, seen: cursors[session] ?? 0 },
        });
      }
      return state.chat;
    },
    clear: () => {
      // Keep the active cursor so the old session cannot refill a deliberately cleared view.
      publish({ ...state, past: [], chat: { ...emptyChat, seen: state.chat.seen } });
    },
  };
}

// Webview memory survives panel remounts; it never persists session actions or crosses project/seat scopes.
const conversations = new Map<string, Map<ChatDeps, ReturnType<typeof transcriptStore>>>();
const keyFor = (project: string, seat: string, machine?: string) => JSON.stringify([project, seat, machine ?? null]);

export function clearConversationTranscript(project: string) {
  for (const store of conversations.get(keyFor(project, "orchestrator"))?.values() ?? []) store.clear();
}

function display(state: Conversation): ChatState {
  if (!state.past.length) return state.chat;
  const turns: Turn[] = [];
  const results: ChatState["results"] = {};
  state.past.forEach(({ chat }, index) => {
    if (index) turns.push(boundary);
    const id = (tool: string) => `previous:${index}:${tool}`;
    for (const turn of chat.turns) turns.push({ ...turn, queued: undefined,
      blocks: turn.blocks.map(block => block.tool_id ? { ...block, tool_id: id(block.tool_id) } : block),
    });
    for (const result of Object.values(chat.results)) results[id(result.tool_id)] = { ...result, tool_id: id(result.tool_id) };
  });
  turns.push(boundary, ...state.chat.turns);
  return { ...state.chat, turns, results: { ...results, ...state.chat.results }, continued: true };
}

export function useConversationTranscript(connection: ChatDeps, project: string, seat: string, machine?: string, sessionId?: string) {
  const store = useMemo(() => {
    if (sessionId) return transcriptStore();
    const key = keyFor(project, seat, machine);
    let connections = conversations.get(key);
    if (!connections) { connections = new Map(); conversations.set(key, connections); }
    let found = connections.get(connection);
    if (!found) { found = transcriptStore(); connections.set(connection, found); }
    return found;
  }, [connection, project, seat, machine, sessionId]);
  const state = useSyncExternalStore(store.subscribe, store.get);
  const visible = useMemo(() => display(state), [state]);
  return { chat: state.chat, visible, setChat: store.update, bindTranscript: store.bind };
}
