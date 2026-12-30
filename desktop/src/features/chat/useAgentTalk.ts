// #18959: one read of this session's messages when the chat opens, then the hub's event stream. Which messages come
// is the hub's decision: it answers with what this person's key may read.
import { useEffect, useMemo, useRef, useState } from "react";
import { HubClient, hubForProject, type HubEvent } from "../../shared/api/client";
import { coalesce } from "../../shared/keepSame";
import { useOwnMachineId } from "../../v2/ui/useMachineId";
import { mergeTalk, said, talkMessage, type Said, type TalkMessage } from "./talkItems";

/** How many messages a chat holds; the hub's log gives no more than this at once. */
export const TALK_KEPT = 2000;
/** A failed read and a message the stream cut are both read again no sooner than this. */
const AGAIN_MS = 30_000, WHOLE_MS = 5_000, WHOLE_LAST = 50;
const NONE: readonly TalkMessage[] = [];
const NO_ONE: ReadonlyMap<string, string> = new Map();

export function useProjectClient(project: string | null): HubClient | null {
  const [resolved, setResolved] = useState<{ project: string; client: HubClient } | null>(null);
  useEffect(() => {
    if (!project) return;
    let alive = true;
    hubForProject(project)
      .then(base => { if (alive && /^https?:\/\/\S+$/.test(base)) setResolved({ project, client: new HubClient(base) }); })
      .catch(() => {});
    return () => { alive = false; };
  }, [project]);
  return project && resolved?.project === project ? resolved.client : null;
}

/** `agents` is which agent runs a session, where the hub knows it. */
type AgentTalk = { me: string; messages: readonly Said[]; agents: ReadonlyMap<string, string> };
type Talk = { me: string; messages: readonly TalkMessage[]; agents: ReadonlyMap<string, string> };

export function useAgentTalk(project: string, enabled: boolean): AgentTalk {
  const client = useProjectClient(enabled ? project : null);
  const machine = useOwnMachineId();
  const me = enabled && machine ? `${machine}:${project}` : "";
  const [talk, setTalk] = useState<Talk>({ me: "", messages: NONE, agents: NO_ONE });
  useEffect(() => {
    if (!client || !me) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const add = (events: readonly HubEvent[]) => {
      const more = events.flatMap(event => talkMessage(event, me) ?? []);
      if (more.length) setTalk(current => {
        const known = current.me === me ? current.messages : NONE;
        const messages = mergeTalk(known, more, TALK_KEPT);
        return current.me === me && messages === known ? current : { me, messages, agents: current.agents };
      });
      return more;
    };
    const read = (limit: number) => client.events({ type: "message", session: me, limit }).then(({ events }) => { if (alive) add(events ?? []); });
    const load = () => { read(TALK_KEPT).catch(() => { if (alive) timer = setTimeout(load, AGAIN_MS); }); };
    const whole = coalesce(() => { read(WHOLE_LAST).catch(() => {}); }, WHOLE_MS);
    // The stream first, so nothing sent during the read is missed.
    const off = client.streamEvents(event => { if (alive && add([event]).some(message => message.cut)) whole.ask(); });
    load();
    // Which agent runs a session, for its face. A name says it nearly always, so one read is enough.
    client.peers().then(peers => {
      if (alive) setTalk(current => ({ ...current, agents: new Map(peers.flatMap(peer => peer.llm ? [[peer.session, peer.llm] as const] : [])) }));
    }).catch(() => {});
    return () => { alive = false; clearTimeout(timer); whole.stop(); off(); };
  }, [client, me]);
  const mine = talk.me === me ? talk.messages : NONE;
  const seen = useRef(new WeakMap<TalkMessage, Said | null>());
  const messages = useMemo(() => mine.flatMap(message => {
    let one = seen.current.get(message);
    if (one === undefined) { one = said(message, me); seen.current.set(message, one); }
    return one ?? [];
  }), [mine, me]);
  return { me, messages, agents: talk.agents };
}
