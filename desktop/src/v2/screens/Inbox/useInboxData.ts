import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { FileHold, HubClient, Message, Peer, Proposal } from "../../../shared/api/client";

type InboxData = {
  me: string; messages: Message[]; peers: Peer[]; proposals: Proposal[]; holds: FileHold[];
  loaded: boolean; loading: boolean; error: string;
};
const INITIAL: InboxData = { me: "", messages: [], peers: [], proposals: [], holds: [], loaded: false, loading: true, error: "" };

export function useInboxData(client: HubClient) {
  const [data, setData] = useState(INITIAL);
  const pull = useRef<() => Promise<void>>(async () => {});
  const reload = useCallback(() => pull.current(), []);

  useEffect(() => {
    let alive = true;
    let request = 0;
    let applied = 0;
    let me = "";
    setData(INITIAL);
    const load = async () => {
      const revision = ++request;
      setData(current => ({ ...current, loading: true }));
      try {
        const identity = me || await invoke<string>("identity_name", { base: client.baseUrl });
        if (!alive) return;
        if (!identity?.trim()) throw new Error("Signed identity is unavailable");
        me = identity;
        const [mail, peers, proposals, holds] = await Promise.all([
          client.inbox(me), client.peers(), client.proposals({ status: "pending" }), client.holds(),
        ]);
        if (!alive || revision <= applied) return;
        applied = revision;
        setData({ me, messages: (mail.messages ?? []).filter(message => message.to === me), peers,
          proposals: proposals.proposals ?? [], holds: holds.holds ?? [], loaded: true, loading: false, error: "" });
      } catch (reason) {
        if (alive && revision > applied) {
          applied = revision;
          setData(current => ({ ...current, loading: false,
            error: reason instanceof Error ? reason.message : String(reason) }));
        }
      }
    };
    pull.current = load;
    void load();
    const timer = setInterval(() => void load(), 30_000);
    const off = client.streamEvents(event => {
      if (event.type === "message" || event.type.startsWith("proposal.") || event.type.startsWith("hold.")) void load();
    });
    return () => { alive = false; clearInterval(timer); off(); };
  }, [client]);

  return { ...data, reload };
}
