import { Icon as UIIcon } from "../../ui/Icon";
// The one-line message to a seat, delivered through the hub bus at its next turn boundary (#13987).
import { useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { CornerDownLeft, TerminalSquare } from "lucide-react";
import { invoke } from "@tauri-apps/api/core";
import { isPinned } from "../../../features/chat/scrollPin";
import { emptyChat, type Turn } from "../../../features/chat/streaming";
import type { TranscriptMessage } from "../../../features/code/sessionsApi";
import { ownMachineNames } from "../../../features/workspace/herdr";
import type { HubClient, Message } from "../../../shared/api/client";
import { keepSame } from "../../../shared/keepSame";
import { Transcript } from "../../chat/Transcript";
import type { SeatView } from "./seatModel";

export type MessageProps = {
  client: HubClient; messageRef?: RefObject<HTMLInputElement | null>;
  /** #14619: words the editor's Send to seat put here; never sent until the operator presses Enter */
  draft?: { text: string; nonce: number };
};

export function SeatMessage({ client, project, seat, messageRef, draft, parked, onSent }: MessageProps & {
  project: string; seat: SeatView; parked?: boolean; onSent: () => void;
}) {
  const uniqueId = useId();
  const id = messageRef ? "v2-seatmsg" : uniqueId;
  const [text, setText] = useState("");
  const applied = useRef<number | undefined>(undefined);
  const [state, setState] = useState<"idle" | "sending" | "sent" | "failed">("idle");
  useEffect(() => {
    if (!draft || applied.current === draft.nonce || state === "sending") return;
    applied.current = draft.nonce;
    setText(t => (t.trim() ? `${t}\n${draft.text}` : draft.text));
    setState("idle");
  }, [draft, state]);
  const body = text.trim();
  const sending = useRef(false);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  if (parked) return null;
  const send = async () => {
    if (!body || sending.current) return;
    sending.current = true;
    setState("sending");
    try {
      // The bus addresses sessions, so a moved or ambiguous peer must be reselected.
      const peers = (await client.peers()).filter(p => p.session === seat.session);
      if (!mounted.current) return;
      if (peers.length !== 1 || peers[0].machine !== (seat.machine ?? seat.target.machine) ||
          (peers[0].project && peers[0].project !== project) || seat.session !== seat.target.session ||
          !seat.session.endsWith(`:${project}`)) {
        setState("failed");
        return;
      }
      const result = await client.send(seat.session, body, project);
      if (!result.ok) { setState("failed"); return; }
      setText("");
      setState("sent");
      onSent();
    } catch { setState("failed"); }
    finally { sending.current = false; }
  };
  return (
    <div className="v2-composer mx-3 mb-2 mt-1.5 flex shrink-0 items-center gap-2 rounded-lg px-3 py-1">
      <label htmlFor={id} className="sr-only">Message {seat.label}</label>
      <UIIcon icon={TerminalSquare} size={14} className="shrink-0 text-[var(--v2-muted)]" aria-hidden />
      <input id={id} ref={messageRef} type="text" value={text} readOnly={state === "sending"}
        onChange={e => { setText(e.target.value); if (state !== "idle") setState("idle"); }}
        onKeyDown={e => { if (e.key === "Enter" && !e.repeat && !e.nativeEvent.isComposing) { e.preventDefault(); void send(); } }}
        placeholder={`Message ${seat.label} at its next turn`}
        className="v2-composer-field min-w-0 flex-1 border-0 bg-transparent py-1.5 text-v2-base text-[var(--v2-text)] outline-none placeholder:text-[var(--v2-muted)]" />
      {state === "sent" && <span role="status" className="text-v2-small text-[var(--v2-ok)]">sent</span>}
      {state === "failed" && <span role="alert" className="text-v2-small text-[var(--v2-bad)]">not sent</span>}
      <span className="shrink-0 text-v2-small text-[var(--v2-muted)]">next turn</span>
      <button type="button" aria-label={`Send to ${seat.label}`} title="Send (delivered at its next turn boundary)"
        disabled={!body || state === "sending"} onClick={() => void send()}
        className="v2-hover inline-flex shrink-0 items-center gap-1 rounded-sm border border-[var(--v2-edge-2)] bg-transparent px-1.5 py-0.5 text-v2-small text-[var(--v2-text-2)] disabled:opacity-40">
        <UIIcon icon={CornerDownLeft} size={12} aria-hidden />send
      </button>
    </div>
  );
}

type Activity = { turns: Turn[] } | { messages: Message[]; source: string } | { error: string };

async function readActivity(client: HubClient, project: string, session: string, agent: string,
  machine: string | undefined, canPeek: RefObject<boolean>): Promise<Activity> {
  if (!machine || (await ownMachineNames()).includes(machine)) {
    try {
      const rows: TranscriptMessage[] = JSON.parse(await invoke<string>("session_transcript", { project, seat: agent, machine }));
      if (rows?.length) return { turns: rows.map(({ role, text }) => ({ role, blocks: [{ kind: "text", text }] })) };
    } catch { /* No verified local transcript. The runner's inbox is independent of its CLI. */ }
  }
  if (canPeek.current) {
    try {
      const { messages } = await client.inbox(session);
      return { source: "inbox", messages: messages.filter(m => (!m.project || m.project === project) && (m.to === session || m.to === "all"))
        .sort((a, b) => a.id - b.id).slice(-100) };
    } catch (error) {
      // Signed desktops cannot peek another identity's inbox. The project feed exposes message previews.
      if (!(error instanceof Error) || !error.message.includes("→ 403")) throw error;
      canPeek.current = false;
    }
  }
  const { events } = await client.events({ project, type: "message" });
  const messages = events.flatMap(e => e.project === project && e.type === "message" && e.toSession === session && e.by && e.text
    ? [{ id: e.msgId ?? e.id ?? e.ts, ts: e.ts, from: e.by, to: session, text: e.text }] : []);
  return { source: "project previews", messages: messages.slice(-100) };
}

export function RunnerChat({ client, project, seat, visible, revision }: {
  client: HubClient; project: string; seat: SeatView; visible: boolean; revision: number;
}) {
  const [activity, setActivity] = useState<Activity>();
  const scroller = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const canPeek = useRef(true);
  const { session, agent } = seat;
  const machine = seat.machine ?? seat.target.machine;
  useEffect(() => {
    if (!visible) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      const next = await readActivity(client, project, session, agent, machine, canPeek)
        .catch(() => ({ error: "Runner messages unavailable. Retrying…" }));
      if (!alive) return;
      setActivity(previous => keepSame(previous, next));
      timer = setTimeout(refresh, 5000);
    };
    void refresh();
    return () => { alive = false; clearTimeout(timer); };
  }, [client, project, session, agent, machine, visible, revision]);
  useEffect(() => {
    const el = scroller.current;
    if (visible && el && pinned.current) el.scrollTop = el.scrollHeight;
  }, [visible, activity]);

  return <>
    <div className="shrink-0 border-b border-[var(--v2-edge)] px-4 py-2 text-v2-small text-[var(--v2-muted)]">
      {!activity ? "Reading conversation…" : "turns" in activity ? "Session transcript" :
        "messages" in activity ? `Runner messages · ${activity.source}` : "Runner messages"}
    </div>
    <div ref={scroller} role="log" aria-label={`${seat.label} conversation`} className="min-h-0 flex-1 overflow-y-auto"
      onScroll={e => { pinned.current = isPinned(e.currentTarget); }}>
      {activity && ("turns" in activity ? <Transcript turns={activity.turns} results={emptyChat.results} working={seat.presence === "working"} />
        : <div className="space-y-3 p-4 text-v2-body text-[var(--v2-muted)]">
          {"error" in activity ? activity.error : !activity.messages.length ? "No runner messages yet." : activity.messages.map(m =>
            <div key={m.id}>
              <div className="mb-1 text-v2-small">{m.from} · {new Date(m.ts).toLocaleString()}</div>
              <p className="whitespace-pre-wrap break-words text-[var(--v2-text)]">{m.text}</p>
            </div>)}
        </div>)}
    </div>
  </>;
}
