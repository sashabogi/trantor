import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useNeedsYou } from "../../../features/inbox/needsYouStore";
import { addressedToMe } from "../../../features/inbox/needsYou";
import type { FileHold, HubEvent, IntakeTicket, HubClient, Message, Peer, Proposal } from "../../../shared/api/client";

type InboxData = {
  intake: IntakeTicket[]; filings: HubEvent[];
  me: string; messages: Message[]; peers: Peer[]; proposals: Proposal[]; holds: FileHold[];
  loaded: boolean; loading: boolean; error: string;
};
const INITIAL: InboxData = { intake: [], filings: [], me: "", messages: [], peers: [], proposals: [], holds: [], loaded: false, loading: true, error: "" };

export function useInboxData(client: HubClient, includeArchive = true) {
  const shared = useNeedsYou(client);
  const modern = !!shared.view;
  const enabled = shared.loaded && (!modern || includeArchive);
  const [data, setData] = useState(INITIAL);
  const pull = useRef<() => Promise<void>>(async () => {});
  const reload = useCallback(async () => { await Promise.all([shared.reload(), pull.current()]); }, [client]);

  useEffect(() => {
    if (!enabled) return;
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
        const [mail, peers, proposals, holds, intake, filings] = await Promise.all([
          client.inbox(me), client.peers(),
          modern ? Promise.resolve({ proposals: [] }) : client.proposals({ status: "pending" }),
          modern ? Promise.resolve({ holds: [] }) : client.holds(),
          // An older or project-only hub must still show ordinary mail.
          modern ? Promise.resolve([]) : client.intake().catch(() => []),
          client.events({ type: "intake.filed" }).then(r => r.events).catch(() => []),
        ]);
        if (!alive || revision <= applied) return;
        applied = revision;
        setData({ me, intake, filings, messages: (mail.messages ?? []).filter(message => addressedToMe(message, me)), peers,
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
      if (["created", "moved", "updated"].includes(event.type) || event.type.startsWith("intake.") || event.type === "message" || event.type.startsWith("proposal.") || event.type.startsWith("hold.")) void load();
    });
    return () => { alive = false; clearInterval(timer); off(); };
  }, [client, enabled, modern]);

  return { ...data, view: shared.view, loaded: modern || data.loaded,
    loading: shared.loading || (enabled && data.loading), error: shared.error || data.error, reload };
}
